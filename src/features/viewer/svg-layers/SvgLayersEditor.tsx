import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowUUpLeftIcon, ArrowUUpRightIcon, EyeIcon, EyeSlashIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Skeleton, TextField } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import { applyLayerEdits, isUnchanged, meaningfulEdits, NO_EDITS, serializeSvg, type LayerEdits, type SvgLayer } from "@shared/svg-layers";
import { tip } from "@/app/TipLayer";
import { applyResult, feedKeys } from "@/features/feed/cache";
import { DiscardDialog, useEditorShell, type LeaveEditor } from "../editor/editor-shared";
import { attemptAfter, isEarlierSave, nextAttempt, sendSave, type SaveAttempt } from "../editor/save-edit";
import { useViewerLayers } from "../layers";
import { errorText } from "../ViewerParts";
import { isLayerHidden, layerChanged, moveLayer, setLayerText, toggleLayer } from "./edits";
import { canRedo, canUndo, record, redo, startHistory, undo, type History } from "./history";
import { layerVisibleAt, pickLayer } from "./hit-map";
import { layerRect, layersAtPoint, mountSvg, moveToView, screenToParent, screenToView, syncLive, viewRectToScreen } from "./live-svg";
import { useSvgSource, type SvgSource } from "./source";
import { useHitMaps } from "./use-hit-maps";
import "./svg-layers.css";

const OPEN_POPUP = ".yk-overlay";
const DRAG_SLOP_PX = 3, TOUCH_RADIUS_PX = 12, MOUSE_RADIUS_PX = 3;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export const canEditLayers = (item: FeedItem) => item.kind === "image" && item.status === "ready" && item.svgUrl !== undefined;

type Box = { left: number; top: number; width: number; height: number };
type Drag = { pointerId: number; key: string; x: number; y: number; base: { x: number; y: number }; toParent: (dx: number, dy: number) => { x: number; y: number }; step: string; moving: boolean; tapSelects?: string };

export function SvgLayersEditor({
  item, onClose, onSaved, leaveRef,
}: { item: FeedItem; onClose: () => void; onSaved: (result: FeedItem, open: boolean) => void; leaveRef?: RefObject<LeaveEditor | null> }) {
  const client = useQueryClient();
  const host = useViewerLayers();
  const rootRef = useRef<HTMLDivElement>(null);
  const { source, retry } = useSvgSource(item.kind === "image" ? (item.svgUrl ?? "") : "");
  const ready = source.state === "ready" ? source : null;
  const [history, setHistory] = useState<History<LayerEdits>>(() => startHistory(NO_EDITS));
  const edits = history.present;
  const [selected, setSelected] = useState<string | null>(null);
  const pickedInList = useRef(false);
  const selectInList = useCallback((key: string | null) => { pickedInList.current = key !== null; setSelected(key); }, []);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<SaveAttempt | null>(null);
  const unsaved = ready !== null && !isUnchanged(ready.root, edits);
  const unsavedRef = useRef(false);
  unsavedRef.current = unsaved;

  const change = useCallback((next: (cur: LayerEdits) => LayerEdits, mergeKey?: string) => {
    if (savingRef.current) return;
    setError(null);
    setHistory((cur) => record(cur, next(cur.present), mergeKey));
  }, []);
  const stepBack = useCallback(() => { if (!savingRef.current) setHistory(undo); }, []);
  const stepForward = useCallback(() => { if (!savingRef.current) setHistory(redo); }, []);
  const { mounted, leaving, setLeaving, close } = useEditorShell({ onClose, leaveRef, savingRef, unsavedRef, rootRef });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(OPEN_POPUP)) return;
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && (key === "z" || (key === "y" && e.ctrlKey))) {
        e.preventDefault();
        return (key === "y" || e.shiftKey ? stepForward : stepBack)();
      }
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!savingRef.current) close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [close, stepBack, stepForward]);

  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  useLayoutEffect(() => { shadowRef.current = ready && canvasRef.current ? mountSvg(canvasRef.current, ready.live, ready.root) : null; }, [ready]);
  useLayoutEffect(() => { if (ready && shadowRef.current) syncLive(shadowRef.current, ready.root, ready.layers, edits); }, [ready, edits]);

  const maps = useHitMaps(ready, edits.texts);
  const visibleRect = useCallback((shadow: ShadowRoot, key: string) => {
    const map = maps.get(key);
    if (!map) return layerRect(shadow, key);
    if (!map.bounds) return null;
    const offset = moveToView(shadow, key, edits.moves[key] ?? { x: 0, y: 0 });
    return viewRectToScreen(shadow, { ...map.bounds, x: map.bounds.x + offset.x, y: map.bounds.y + offset.y });
  }, [maps, edits.moves]);

  const [box, setBox] = useState<Box | null>(null);
  const measure = useCallback(() => {
    const shadow = shadowRef.current, frame = frameRef.current?.getBoundingClientRect();
    const layer = ready?.layers.find((one) => one.key === selected);
    const rect = shadow && layer && !isLayerHidden(edits, layer) ? visibleRect(shadow, layer.key) : null;
    if (!frame || !rect) return setBox(null);
    const left = Math.max(rect.left, frame.left), top = Math.max(rect.top, frame.top);
    const right = Math.min(rect.right, frame.right), bottom = Math.min(rect.bottom, frame.bottom);
    setBox(right > left && bottom > top ? { left: left - frame.left, top: top - frame.top, width: right - left, height: bottom - top } : null);
  }, [selected, ready, edits, visibleRect]);
  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [measure, ready]);

  const drag = useRef<Drag | null>(null);
  const drags = useRef(0);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const shadow = shadowRef.current;
    if (!ready || !shadow || savingRef.current || e.button > 0) return;
    const view = screenToView(shadow);
    if (!view) return;
    let underPoint: Set<string> | null = null;
    const hit = {
      maps, edits, point: view.point(e.clientX, e.clientY),
      radius: (e.pointerType === "touch" ? TOUCH_RADIUS_PX : MOUSE_RADIUS_PX) * view.scale,
      fallback: (layer: SvgLayer) => (underPoint ??= layersAtPoint(shadow, ready.layers, e.clientX, e.clientY)).has(layer.key),
      offsetOf: (layer: SvgLayer, move: { x: number; y: number }) => moveToView(shadow, layer.key, move),
    };
    const top = pickLayer({ ...hit, layers: ready.layers });
    const current = selected ? (ready.layers.find((l) => l.key === selected) ?? null) : null;
    const layer = current && pickedInList.current && layerVisibleAt(hit, current) ? current : top;
    if (!layer) { pickedInList.current = false; return setSelected(null); }
    if (layer === top) { pickedInList.current = false; setSelected(layer.key); }
    const toParent = screenToParent(shadow, layer.key);
    if (!toParent) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drags.current += 1;
    drag.current = {
      pointerId: e.pointerId, key: layer.key, x: e.clientX, y: e.clientY, base: edits.moves[layer.key] ?? { x: 0, y: 0 },
      toParent, step: `drag:${drags.current}`, moving: false, tapSelects: top && top !== layer ? top.key : undefined,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = drag.current;
    if (!cur || cur.pointerId !== e.pointerId) return;
    const dx = e.clientX - cur.x, dy = e.clientY - cur.y;
    if (!cur.moving && Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
    cur.moving = true;
    const delta = cur.toParent(dx, dy);
    change((now) => ({ ...now, moves: { ...now.moves, [cur.key]: { x: cur.base.x + delta.x, y: cur.base.y + delta.y } } }), cur.step);
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = drag.current;
    if (cur?.pointerId !== e.pointerId) return;
    drag.current = null;
    if (e.type === "pointerup" && !cur.moving && cur.tapSelects) { pickedInList.current = false; setSelected(cur.tapSelects); }
  };

  const onStageKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const arrow = ARROWS[e.key], shadow = shadowRef.current;
    if (!arrow || !selected || !shadow) return;
    e.preventDefault();
    const toParent = screenToParent(shadow, selected);
    if (!toParent) return;
    const step = e.shiftKey ? 10 : 1;
    const delta = toParent(arrow[0] * step, arrow[1] * step);
    change((now) => moveLayer(now, selected, delta.x, delta.y), `keys:${selected}`);
  };

  const save = async () => {
    if (!ready || !unsaved || savingRef.current) return;
    savingRef.current = true;
    const current = (attempt.current = nextAttempt(attempt.current, meaningfulEdits(ready.root, edits)));
    setSaving(true);
    setError(null);
    try {
      const svg = serializeSvg(applyLayerEdits(ready.root, edits));
      const query = new URLSearchParams({ sourceResultId: item.id, clientId: current.clientId });
      const result = await sendSave(`/api/svg-layers?${query}`, { headers: { "content-type": "image/svg+xml" }, body: svg }, current);
      applyResult(client, result);
      onSaved(result, mounted.current);
    } catch (failure) {
      attempt.current = attemptAfter(current, failure);
      if (isEarlierSave(failure)) void client.invalidateQueries({ queryKey: feedKeys.root });
      setError(errorText(failure, "Не получилось сохранить"));
      savingRef.current = false;
      setSaving(false);
    }
  };

  const ratio = item.width > 0 && item.height > 0 ? item.width / item.height : 1;

  return createPortal(
    <>
      <div ref={rootRef} className="crop editor layers" role="dialog" aria-modal="true" aria-label="Слои" tabIndex={-1} data-testid="svg-layers">
        <div className="crop__stage" inert={saving}>
          <div
            ref={frameRef} className={`layers__frame${ready ? "" : " layers__frame--wait"}`} style={{ "--crop-ratio": ratio } as CSSProperties}
            tabIndex={ready ? 0 : -1} role="application" aria-label="Рисунок: выберите слой касанием и тяните его. Стрелки двигают выбранный слой"
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onKeyDown={onStageKey}
            data-testid="layers-stage" data-hit-maps={ready && ready.layers.every((l) => maps.has(l.key)) ? "ready" : "drawing"}
          >
            {ready ? <div ref={canvasRef} className="layers__canvas" data-testid="layers-canvas" /> : <img src={item.previewUrl ?? item.thumbUrl ?? undefined} alt="" className="crop__picture" />}
            {box && <i className="layers__box" style={box} data-testid="layers-box" />}
          </div>
        </div>
        <aside className="crop__panel">
          <header className="crop__head">
            <strong className="layers__title">Слои</strong>
            <div className="layers__head-actions">
              <Button variant="ghost" icon={ArrowUUpLeftIcon} {...tip("Отменить")} onClick={stepBack} disabled={!canUndo(history) || saving} data-testid="layers-undo" />
              <Button variant="ghost" icon={ArrowUUpRightIcon} {...tip("Вернуть")} onClick={stepForward} disabled={!canRedo(history) || saving} data-testid="layers-redo" />
              <Button variant="ghost" icon={XIcon} {...tip("Закрыть")} onClick={close} disabled={saving} data-testid="layers-close" />
            </div>
          </header>
          <div className="editor__body" inert={saving}>
            <LayersBody source={source} retry={retry} close={close} edits={edits} selected={selected} onSelect={selectInList}
              onToggle={(layer) => change((now) => toggleLayer(now, layer))}
              onText={(slotKey, text) => change((now) => setLayerText(now, slotKey, text), `text:${slotKey}`)} />
          </div>
          {error && <p className="crop__note crop__note--warn" role="alert" data-testid="layers-error">{error}</p>}
          <div className="crop__actions">
            <Button variant="secondary" className="crop__run" onClick={close} disabled={saving} data-testid="layers-cancel">Отмена</Button>
            <Button variant="primary" className="crop__run" onClick={() => void save()} loading={saving} disabled={!unsaved || saving}
              data-tip={unsaved ? "Появится в ленте новой работой, исходная останется" : "Пока ничего не изменено"} data-testid="layers-save">
              Сохранить
            </Button>
          </div>
        </aside>
      </div>
      <DiscardDialog leaving={leaving} onClose={() => setLeaving(null)} testPrefix="layers" />
    </>,
    host,
  );
}

function LayersBody({
  source, retry, close, edits, selected, onSelect, onToggle, onText,
}: {
  source: SvgSource; retry: () => void; close: () => void; edits: LayerEdits; selected: string | null;
  onSelect: (key: string) => void; onToggle: (layer: SvgLayer) => void; onText: (slotKey: string, text: string) => void;
}) {
  if (source.state === "loading") {
    return (
      <div className="layers__state" aria-live="polite" data-testid="layers-loading">
        <p className="layers__lead">Открываю слои…</p>
        <Skeleton lines={["70%", "55%", "62%", "48%"]} label="Открываю слои" />
      </div>
    );
  }
  if (source.state === "failed" || source.state === "unreadable" || source.layers.length === 0) {
    const failed = source.state === "failed";
    const lead = failed ? "Не получилось открыть файл"
      : source.state === "unreadable" && source.reason === "too_large" ? "Файл слишком большой для слоёв"
        : "В этом рисунке нет слоёв, которые можно править";
    return (
      <div className="layers__state" role={failed ? "alert" : undefined} data-testid={failed ? "layers-failed" : "layers-empty"}>
        <p className="layers__lead">{lead}</p>
        <p className="layers__hint">{failed ? "Проверьте интернет и попробуйте ещё раз." : "Сам рисунок в ленте остался как был — его можно скачать или взять референсом."}</p>
        <div className="layers__state-actions">
          {failed && <Button onClick={retry} data-testid="layers-retry">Повторить</Button>}
          <Button variant="secondary" onClick={close}>Закрыть</Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="layers__hint">Выберите слой в списке или на рисунке и тяните его. Глаз прячет слой.</p>
      <ul className="layers__list" aria-label="Слои рисунка" data-testid="layers-list">
        {[...source.layers].reverse().map((layer) => {
          const hidden = isLayerHidden(edits, layer), active = layer.key === selected;
          return (
            <li key={layer.key} className="layers__item" data-selected={active || undefined} data-testid="layers-item">
              <div className="layers__row">
                <button type="button" className="layers__eye" aria-label={hidden ? `Показать слой «${layer.name}»` : `Скрыть слой «${layer.name}»`}
                  aria-pressed={hidden} onClick={() => onToggle(layer)} data-testid="layers-eye">
                  {hidden ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
                </button>
                <button type="button" className="layers__name" aria-pressed={active} onClick={() => onSelect(layer.key)} data-hidden={hidden || undefined}>
                  <span className="layers__label">{layer.name}</span>
                  {layerChanged(source.root, edits, layer) && <i className="editor__dot" aria-label="есть изменения" />}
                </button>
              </div>
              {active && layer.texts.length > 0 && (
                <div className="layers__texts">
                  {layer.texts.map((slot, index) => (
                    <TextField key={slot.key} size="sm" aria-label={`Надпись ${index + 1} слоя «${layer.name}»`}
                      value={edits.texts[slot.key] ?? slot.text} onChange={(e) => onText(slot.key, e.target.value)} data-testid="layers-text" />
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
