import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  ArrowsCounterClockwiseIcon, CircleDashedIcon, CircleNotchIcon, EraserIcon, EyeIcon, EyeSlashIcon,
  GradientIcon, MinusIcon, MountainsIcon, PaintBrushIcon, PlusIcon, SelectionInverseIcon, TrashIcon,
  XIcon, type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { Button } from "@ykurilov/ds-react";
import type { MaskArea } from "@shared/api/image-masks";
import { LOCAL_CONTROLS, maskAreaOf, type ControlSpec, type LocalControlId } from "@shared/photo-edit/controls";
import type { EditRecipe, Mask } from "@shared/photo-edit/recipe";
import { tip } from "@/app/TipLayer";
import { useMenuNavigation } from "@/lib/useDismiss";
import { useOpenMenu } from "../open-menu";
import { ControlSlider } from "../panels/Slider";
import type { BrushSettings } from "./MaskOverlay";
import { addMask, addPart, KIND_LABEL, kindOf, maskLabel, partLabel, removeMask, removePart, setMaskAmount, setMaskLocal, shapeOf, toggleInvert, updatePart, waitingAreas, type MaskKind, type MaskOp } from "./mask-draft";
import type { AreaMasks } from "./useAreaMasks";

export const KIND_ICON: Record<MaskKind, PhosphorIcon> = {
  sky: MountainsIcon, brush: PaintBrushIcon, linear: GradientIcon, radial: CircleDashedIcon,
};
const KINDS: { kind: MaskKind; caption: string }[] = [
  { kind: "sky", caption: "Нейросеть найдёт небо" },
  { kind: "brush", caption: "Нарисуйте область сами" },
  { kind: "linear", caption: "Плавно от края — небо, передний план" },
  { kind: "radial", caption: "Круг или овал с мягким краем" },
];
const LOCAL_GROUPS: { label: string; ids: LocalControlId[] }[] = [
  { label: "Свет", ids: ["exposure", "contrast", "highlights", "shadows", "whites", "blacks"] },
  { label: "Цвет", ids: ["temperature", "tint", "saturation"] },
  { label: "Детали", ids: ["texture", "clarity", "dehaze", "sharpness", "noiseReduction"] },
];
const AMOUNT: ControlSpec = { id: "amount", label: "Сила", min: 0, max: 100, neutral: 100, low: "слабее", high: "сильнее" };
const FEATHER: ControlSpec = { id: "feather", label: "Мягкость края", min: 0, max: 100, neutral: 50, low: "резче", high: "мягче" };
const BRUSH_SPECS = {
  size: { id: "size", label: "Размер", min: 1, max: 50, neutral: 8, low: "меньше", high: "больше" },
  feather: FEATHER,
  flow: { id: "flow", label: "Плотность", min: 1, max: 100, neutral: 100, low: "прозрачнее", high: "плотнее" },
} satisfies Record<string, ControlSpec>;

type Waiting = { area: MaskArea; text: string; short: string; busy: boolean; retry: boolean } | null;
const AREA_TEXT: Record<MaskArea, { busy: string; empty: string }> = {
  sky: { busy: "Ищу небо…", empty: "Неба на этом фото не нашлось" },
};

function waitingOf(mask: Mask, areas: AreaMasks): Waiting {
  const area = waitingAreas(mask)[0];
  if (!area) return null;
  const state = areas.states[area];
  if (state.status === "error") return { area, text: state.text, short: "Не получилось выделить", busy: false, retry: state.retry };
  if (state.status === "empty") return { area, text: AREA_TEXT[area].empty, short: "Не нашлось на фото", busy: false, retry: false };
  return { area, text: AREA_TEXT[area].busy, short: AREA_TEXT[area].busy, busy: true, retry: false };
}

function dropWaiting(recipe: EditRecipe, mask: Mask, area: MaskArea): EditRecipe {
  let next = recipe;
  for (let i = mask.parts.length - 1; i >= 0; i -= 1) {
    const part = mask.parts[i]!;
    if (part.kind === "ai" && !part.maskId && maskAreaOf(part.area) === area) next = removePart(next, mask.id, i);
  }
  return next;
}

export type MasksController = {
  recipe: EditRecipe; onRecipe: (change: (r: EditRecipe) => EditRecipe) => void; areas: AreaMasks; thumbs: Record<string, string>;
  selected: string | null; onSelect: (id: string | null, part?: number) => void; part: number; onPart: (index: number) => void;
  overlay: boolean; onOverlay: (on: boolean) => void; onSliding: (sliding: boolean) => void; brush: BrushSettings; onBrush: (b: BrushSettings) => void;
};

const availableKinds = (areas: AreaMasks) =>
  KINDS.filter(({ kind }) => {
    if (kind === "brush" || kind === "linear" || kind === "radial") return true;
    const s = areas.states[maskAreaOf(kind)];
    return s.status !== "empty" && !(s.status === "error" && s.unavailable);
  });

export function useMaskActions(c: MasksController) {
  const reqIfAi = (kind: MaskKind) => { if (kind !== "brush" && kind !== "linear" && kind !== "radial") c.areas.request(maskAreaOf(kind)); };
  const addNew = (kind: MaskKind) => {
    const added = addMask(c.recipe, shapeOf(kind, c.areas.ids));
    if (!added) return;
    c.onRecipe((r) => (r === c.recipe ? added.recipe : (addMask(r, shapeOf(kind, c.areas.ids))?.recipe ?? r)));
    c.onSelect(added.id, 0);
    c.onOverlay(true);
    reqIfAi(kind);
  };
  const addTo = (id: string, kind: MaskKind, op: MaskOp) => {
    const added = addPart(c.recipe, id, shapeOf(kind, c.areas.ids), op);
    if (!added) return;
    c.onRecipe((r) => (r === c.recipe ? added.recipe : (addPart(r, id, shapeOf(kind, c.areas.ids), op)?.recipe ?? r)));
    c.onPart(added.index);
    c.onOverlay(true);
    reqIfAi(kind);
  };
  return { addNew, addTo };
}

export function KindMenu({ anchor, kinds, label, onPick, onClose, testId }: {
  anchor: HTMLElement; kinds: { kind: MaskKind; caption: string }[]; label: string; onPick: (kind: MaskKind) => void; onClose: () => void; testId: string;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  useOpenMenu(onClose);
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect();
    const h = menuRef.current?.offsetHeight ?? 0, w = menuRef.current?.offsetWidth ?? 0;
    const left = Math.max(8, Math.min(box.left, window.innerWidth - w - 8));
    setStyle(box.bottom + 6 + h <= window.innerHeight - 8 ? { left, top: box.bottom + 6 } : { left, bottom: Math.max(8, window.innerHeight - box.top + 6) });
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
  }, [anchor]);
  useMenuNavigation(menuRef, anchor, onClose);
  return (
    <div ref={menuRef} className="mask-menu" role="menu" aria-label={label} style={style} data-testid={testId}>
      {kinds.map(({ kind, caption }) => {
        const Icon = KIND_ICON[kind];
        return (
          <button key={kind} type="button" role="menuitem" className="mask-menu__item" onClick={() => { onClose(); onPick(kind); }} data-testid={`${testId}-${kind}`}>
            <span className="mask-menu__icon"><Icon size={18} aria-hidden /></span>
            <span className="mask-menu__text"><b>{KIND_LABEL[kind]}</b><span>{caption}</span></span>
          </button>
        );
      })}
    </div>
  );
}

export function KindMenuButton({
  label, icon, kinds, onPick, disabled, disabledTip, testId, compact = false, size, className,
}: {
  label: string; icon: PhosphorIcon; kinds: { kind: MaskKind; caption: string }[]; onPick: (kind: MaskKind) => void;
  disabled?: boolean; disabledTip?: string; testId: string; compact?: boolean; size?: "sm"; className?: string;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <Button variant="secondary" size={size} className={className} icon={icon} aria-haspopup="menu" aria-expanded={!!anchor} disabled={disabled}
        {...(compact ? tip(label) : disabled && disabledTip ? { "data-tip": disabledTip } : {})}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)} data-testid={testId}>
        {compact ? null : label}
      </Button>
      {anchor && <KindMenu anchor={anchor} kinds={kinds} label={label} onPick={onPick} onClose={() => setAnchor(null)} testId={`${testId}-menu`} />}
    </>
  );
}

function Thumb({ mask, thumbs, busy }: { mask: Mask; thumbs: Record<string, string>; busy?: boolean }) {
  const Icon = KIND_ICON[kindOf(mask.parts[0]!)];
  const src = thumbs[mask.id];
  return <span className="mask-thumb" aria-hidden>{src && !busy ? <img src={src} alt="" /> : busy ? <CircleNotchIcon className="mask-spin" size={18} /> : <Icon size={18} />}</span>;
}

function EmptyMasks({ kinds, onPick }: { kinds: { kind: MaskKind; caption: string }[]; onPick: (kind: MaskKind) => void }) {
  return (
    <div className="masks__empty" data-testid="masks-empty">
      <p>Выделите часть фото и правьте только её: сделайте небо глубже, лицо светлее, фон темнее.</p>
      <div className="masks__kinds">
        {kinds.map(({ kind }) => {
          const Icon = KIND_ICON[kind];
          return (
            <button key={kind} type="button" className="masks__kind" onClick={() => onPick(kind)} data-testid={`masks-start-${kind}`}>
              <Icon size={20} aria-hidden /><span>{KIND_LABEL[kind]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function WaitingNote({ mask, waiting, c }: { mask: Mask; waiting: NonNullable<Waiting>; c: MasksController }) {
  return (
    <div className={`mask-wait${waiting.busy ? "" : " mask-wait--problem"}`} role="status" data-testid="mask-status">
      {waiting.busy && <CircleNotchIcon className="mask-spin" size={16} aria-hidden />}
      <span>{waiting.text}</span>
      {waiting.retry && <Button variant="secondary" icon={ArrowsCounterClockwiseIcon} onClick={() => c.areas.request(waiting.area)} data-testid="mask-retry">Повторить</Button>}
      {!waiting.busy && (
        <Button variant="secondary" icon={XIcon} data-testid="mask-dismiss" onClick={() => {
          const remaining = mask.parts.filter((p) => !(p.kind === "ai" && !p.maskId && maskAreaOf(p.area) === waiting.area)).length;
          c.onRecipe((r) => dropWaiting(r, mask, waiting.area));
          if (!remaining) c.onSelect(null); else c.onPart(0);
        }}>
          Убрать
        </Button>
      )}
    </div>
  );
}

export function MaskDetail({ mask, c, phone = false }: { mask: Mask; c: MasksController; phone?: boolean }) {
  const { addTo } = useMaskActions(c);
  const kinds = availableKinds(c.areas);
  const waiting = waitingOf(mask, c.areas);
  const part = mask.parts[c.part] ?? mask.parts[0]!;
  const partIndex = mask.parts[c.part] ? c.part : 0;
  const fullParts = mask.parts.length >= 12;
  const { onSliding } = c;

  useEffect(() => {
    const stop = () => onSliding(false);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => { window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop); };
  }, [onSliding]);

  const remove = (
    <Button variant="ghost" icon={TrashIcon} {...tip("Удалить выделение")} onClick={() => { c.onRecipe((r) => removeMask(r, mask.id)); c.onSelect(null); }} data-testid="mask-delete" />
  );

  return (
    <div className="mask-detail" data-testid="mask-detail">
      {!phone && <div className="mask-detail__head"><h3 className="mask-detail__title">{maskLabel(mask)}</h3>{remove}</div>}
      <div className="mask-detail__actions">
        <KindMenuButton label="Добавить" icon={PlusIcon} kinds={kinds} onPick={(k) => addTo(mask.id, k, "add")} disabled={fullParts} disabledTip="Частей уже 12 — больше нельзя" testId="mask-add-part" compact={phone} />
        <KindMenuButton label="Вычесть" icon={MinusIcon} kinds={kinds} onPick={(k) => addTo(mask.id, k, "subtract")} disabled={fullParts} disabledTip="Частей уже 12 — больше нельзя" testId="mask-subtract-part" compact={phone} />
        <Button variant="ghost" icon={SelectionInverseIcon} aria-pressed={!!mask.invert} {...tip(mask.invert ? "Вернуть как было" : "Обратить: править всё, кроме выделенного")}
          onClick={() => c.onRecipe((r) => toggleInvert(r, mask.id))} data-testid="mask-invert" />
        <Button variant="ghost" icon={c.overlay ? EyeIcon : EyeSlashIcon} aria-pressed={c.overlay} {...tip(c.overlay ? "Скрыть заливку выделения" : "Показать выделение заливкой")}
          onClick={() => c.onOverlay(!c.overlay)} data-testid="mask-eye" />
        {phone && remove}
      </div>

      {waiting && <WaitingNote mask={mask} waiting={waiting} c={c} />}

      {mask.parts.length > 1 && (
        <ul className="mask-parts" aria-label="Части выделения">
          {mask.parts.map((p, index) => {
            const Icon = KIND_ICON[kindOf(p)];
            return (
              <li key={index} className="mask-parts__item" aria-current={index === partIndex || undefined}>
                <button type="button" className="mask-parts__pick" onClick={() => c.onPart(index)} data-testid={`mask-part-${index}`}>
                  <span className={`mask-parts__op mask-parts__op--${p.op}`} aria-label={p.op === "subtract" ? "вычесть" : "добавить"}>{p.op === "subtract" ? "−" : "+"}</span>
                  <Icon size={16} aria-hidden />
                  <span>{partLabel(p)}</span>
                </button>
                <Button variant="ghost" icon={XIcon} {...tip("Убрать часть")} onClick={() => { c.onRecipe((r) => removePart(r, mask.id, index)); c.onPart(0); }} data-testid={`mask-part-remove-${index}`} />
              </li>
            );
          })}
        </ul>
      )}

      <div className="mask-detail__sliders" onPointerDownCapture={(e: ReactPointerEvent) => { if ((e.target as HTMLElement).matches?.("input[type=range]")) c.onSliding(true); }}>
        {part.kind === "brush" && (
          <div className="mask-brush" data-testid="mask-brush">
            <div className="mask-brush__mode" role="radiogroup" aria-label="Кисть">
              <button type="button" role="radio" aria-checked={!c.brush.erase} className="mask-seg" onClick={() => c.onBrush({ ...c.brush, erase: false })} data-testid="brush-paint"><PaintBrushIcon size={16} aria-hidden /> Рисовать</button>
              <button type="button" role="radio" aria-checked={c.brush.erase} className="mask-seg" onClick={() => c.onBrush({ ...c.brush, erase: true })} data-testid="brush-erase"><EraserIcon size={16} aria-hidden /> Стереть</button>
            </div>
            <p className="mask-hint">{part.strokes.length ? (c.brush.erase ? "Проведите там, где выделение лишнее" : "Проведите ещё, чтобы добавить") : "Проведите по фото там, что нужно выделить"}</p>
            <ControlSlider control={BRUSH_SPECS.size} value={Math.round(c.brush.size * 100)} onChange={(v) => c.onBrush({ ...c.brush, size: v / 100 })} testId="brush-size" />
            <ControlSlider control={BRUSH_SPECS.feather} value={c.brush.feather} onChange={(v) => c.onBrush({ ...c.brush, feather: v })} testId="brush-feather" />
            <ControlSlider control={BRUSH_SPECS.flow} value={c.brush.flow} onChange={(v) => c.onBrush({ ...c.brush, flow: v })} testId="brush-flow" />
          </div>
        )}
        {part.kind === "radial" && (
          <ControlSlider control={FEATHER} value={part.feather} onChange={(feather) => c.onRecipe((r) => updatePart(r, mask.id, partIndex, { ...part, feather }))} testId="mask-feather" />
        )}
        {(part.kind === "linear" || part.kind === "radial") && <p className="mask-hint">Тяните точки на фото</p>}
        <ControlSlider control={AMOUNT} value={mask.amount ?? 100} onChange={(v) => c.onRecipe((r) => setMaskAmount(r, mask.id, v))} testId="mask-amount" />
        {LOCAL_GROUPS.map((group) => (
          <section key={group.label} className="mask-detail__group" aria-label={group.label}>
            <h4>{group.label}</h4>
            {group.ids.map((id) => {
              const spec = LOCAL_CONTROLS.find((ctrl) => ctrl.id === id)!;
              return <ControlSlider key={id} control={spec} value={mask.local[id] ?? spec.neutral} onChange={(v) => c.onRecipe((r) => setMaskLocal(r, mask.id, id, v))} testId={`mask-slider-${id}`} />;
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

export function MasksPanel({ c, footer }: { c: MasksController; footer?: ReactNode }) {
  const { addNew } = useMaskActions(c);
  const masks = c.recipe.masks ?? [];
  const kinds = availableKinds(c.areas);
  const selected = masks.find((m) => m.id === c.selected) ?? null;
  return (
    <div className="masks" data-testid="masks-panel">
      {masks.length === 0 ? <EmptyMasks kinds={kinds} onPick={addNew} /> : (
        <>
          <div className="masks__head">
            <span className="masks__count">{masks.length === 1 ? "1 выделение" : `Выделений: ${masks.length}`}</span>
            <KindMenuButton label="Добавить" icon={PlusIcon} kinds={kinds} onPick={addNew} disabled={masks.length >= 8} disabledTip="Выделений уже 8 — больше нельзя" testId="masks-add" />
          </div>
          <ul className="masks__list" aria-label="Выделения">
            {masks.map((mask) => {
              const waiting = waitingOf(mask, c.areas);
              const isSel = mask.id === c.selected;
              return (
                <li key={mask.id}>
                  <button type="button" className="mask-row" aria-pressed={isSel} onClick={() => c.onSelect(isSel ? null : mask.id, 0)} data-testid={`mask-row-${mask.id}`}>
                    <Thumb mask={mask} thumbs={c.thumbs} busy={waiting?.busy} />
                    <span className="mask-row__text">
                      <b>{maskLabel(mask)}</b>
                      <span className={waiting && !waiting.busy ? "mask-row__problem" : undefined}>
                        {waiting ? waiting.short : mask.invert ? "Обращено" : Object.keys(mask.local).length > 0 ? "Есть правки" : "Пока без правок"}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {selected && <MaskDetail key={selected.id} mask={selected} c={c} />}
      {footer}
    </div>
  );
}

export function MaskChips({ c }: { c: MasksController }) {
  const { addNew } = useMaskActions(c);
  const masks = c.recipe.masks ?? [];
  return (
    <div className="lr-maskbar" role="tablist" aria-label="Выделения" data-testid="mask-chips">
      {masks.map((mask) => (
        <button key={mask.id} type="button" role="tab" className="lr-maskchip" aria-selected={mask.id === c.selected}
          onClick={() => c.onSelect(mask.id === c.selected ? null : mask.id, 0)} data-testid={`mask-chip-${mask.id}`}>
          <Thumb mask={mask} thumbs={c.thumbs} busy={waitingOf(mask, c.areas)?.busy} />
          <span>{maskLabel(mask)}</span>
        </button>
      ))}
      <KindMenuButton label="Добавить выделение" icon={PlusIcon} kinds={availableKinds(c.areas)} onPick={addNew} disabled={masks.length >= 8} testId="masks-add" compact />
    </div>
  );
}

export function PhoneMasksSheet({ c, footer }: { c: MasksController; footer?: ReactNode }): ReactNode {
  const { addNew } = useMaskActions(c);
  const masks = c.recipe.masks ?? [];
  const selected = masks.find((m) => m.id === c.selected) ?? null;
  if (selected) return <><MaskDetail key={selected.id} mask={selected} c={c} phone />{footer}</>;
  if (!masks.length) return <><EmptyMasks kinds={availableKinds(c.areas)} onPick={addNew} />{footer}</>;
  return <><p className="mask-hint mask-hint--pad">Выберите выделение внизу или добавьте новое</p>{footer}</>;
}
