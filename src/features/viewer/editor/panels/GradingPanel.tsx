import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { GRADING_CONTROLS, GRADING_WHEELS, WHEEL_CHANNELS, type GradingControlId, type GradingWheelId } from "@shared/photo-edit/controls";
import type { Grading, Wheel } from "@shared/photo-edit/recipe";
import { ControlSlider } from "./Slider";

const [hueSpec, satSpec, lumSpec] = (["hue", "sat", "lum"] as const).map((id) => WHEEL_CHANNELS.find((c) => c.id === id)!);
const HUE_TRACK = "linear-gradient(90deg, hsl(0 80% 55%), hsl(60 80% 55%), hsl(120 80% 55%), hsl(180 80% 55%), hsl(240 80% 55%), hsl(300 80% 55%), hsl(359 80% 55%))";

function ColorWheel({ id, label, wheel, onWheel }: { id: GradingWheelId; label: string; wheel: Wheel | undefined; onWheel: (values: Wheel) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const set = (event: { clientX: number; clientY: number }) => {
    const rect = ref.current!.getBoundingClientRect();
    const dx = (event.clientX - rect.left) / rect.width - 0.5;
    const dy = 0.5 - (event.clientY - rect.top) / rect.height;
    onWheel({
      hue: Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360) % 360,
      sat: Math.round(Math.min(100, (Math.hypot(dx, dy) / 0.5) * 100)),
    });
  };
  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointer.current !== null || event.button > 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = event.pointerId;
    set(event);
  };
  const onUp = (event: ReactPointerEvent<HTMLDivElement>) => { if (pointer.current === event.pointerId) pointer.current = null; };
  const onKey = (event: ReactKeyboardEvent) => {
    const step = event.shiftKey ? 10 : 1;
    const hue = wheel?.hue ?? 0;
    const sat = wheel?.sat ?? 0;
    const next = { ArrowLeft: { hue: (hue + 360 - step) % 360, sat }, ArrowRight: { hue: (hue + step) % 360, sat }, ArrowUp: { hue, sat: sat + step }, ArrowDown: { hue, sat: Math.max(0, sat - step) } }[event.key];
    if (!next) return;
    event.preventDefault();
    onWheel(next);
  };
  const angle = ((wheel?.hue ?? 0) * Math.PI) / 180;
  const r = (wheel?.sat ?? 0) / 100;
  return (
    <div
      ref={ref}
      className="wheel"
      role="slider"
      tabIndex={0}
      aria-label={`Тонирование: ${label}. Стрелки влево и вправо — оттенок, вверх и вниз — сила`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={wheel?.sat ?? 0}
      aria-valuetext={wheel?.sat ? `оттенок ${wheel.hue ?? 0}, сила ${wheel.sat}` : "без тонирования"}
      onPointerDown={onDown}
      onPointerMove={(event) => pointer.current === event.pointerId && set(event)}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onKeyDown={onKey}
      onDoubleClick={() => onWheel({ hue: 0, sat: 0 })}
      data-testid={`wheel-${id}`}
    >
      <i className="wheel__dot" style={{ left: `${50 + Math.cos(angle) * r * 50}%`, top: `${50 - Math.sin(angle) * r * 50}%` }} aria-hidden />
    </div>
  );
}

export function GradingPanel({
  grading, onWheel, onControl,
}: {
  grading: Grading | undefined;
  onWheel: (wheel: GradingWheelId, values: Wheel) => void;
  onControl: (id: GradingControlId, value: number) => void;
}) {
  const [wheelId, setWheelId] = useState<GradingWheelId>("midtones");
  const wheel = grading?.[wheelId];
  const label = GRADING_WHEELS.find((w) => w.id === wheelId)!.label;
  return (
    <div className="grading" data-testid="grading-panel">
      <div className="lr-seg" role="radiogroup" aria-label="Что тонировать">
        {GRADING_WHEELS.map((option) => (
          <button key={option.id} type="button" role="radio" className="lr-seg__item" aria-checked={wheelId === option.id} onClick={() => setWheelId(option.id)} data-testid={`grading-wheel-${option.id}`}>
            {option.label}
            {grading?.[option.id]?.sat || grading?.[option.id]?.lum ? <i className="editor__dot" aria-label="есть изменения" /> : null}
          </button>
        ))}
      </div>
      <div className="grading__wheel">
        <ColorWheel key={wheelId} id={wheelId} label={label} wheel={wheel} onWheel={(values) => onWheel(wheelId, values)} />
      </div>
      <ControlSlider control={hueSpec!} value={wheel?.hue ?? 0} onChange={(hue) => onWheel(wheelId, { hue })} track={HUE_TRACK} testId={`grading-${wheelId}-hue`} />
      <ControlSlider control={satSpec!} label="Сила" value={wheel?.sat ?? 0} onChange={(sat) => onWheel(wheelId, { sat })} testId={`grading-${wheelId}-sat`} />
      <ControlSlider control={lumSpec!} value={wheel?.lum ?? 0} onChange={(lum) => onWheel(wheelId, { lum })} testId={`grading-${wheelId}-lum`} />
      {GRADING_CONTROLS.map((control) => (
        <ControlSlider key={control.id} control={control} value={grading?.[control.id] ?? control.neutral} onChange={(value) => onControl(control.id, value)} testId={`grading-${control.id}`} />
      ))}
    </div>
  );
}
