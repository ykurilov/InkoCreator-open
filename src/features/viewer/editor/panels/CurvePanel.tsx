import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { CURVE_CHANNELS, type CurveChannel } from "@shared/photo-edit/controls";
import type { CurvePoint, Curves } from "@shared/photo-edit/recipe";
import { STRAIGHT, addPoint, curveLine, movePoint, removePoint } from "../curve";

const VIEW_PAD = 6, DROP_DISTANCE = 24;
const CHANNEL_META: Record<CurveChannel, { label: string; short: string; color: string }> = {
  rgb: { label: "Все", short: "RGB", color: "var(--yk-text)" },
  r: { label: "Красный", short: "R", color: "#e5484d" },
  g: { label: "Зелёный", short: "G", color: "#30a46c" },
  b: { label: "Синий", short: "B", color: "#3e7bfa" },
};
type Drag = { pointerId: number; index: number; points: CurvePoint[] };

export function CurvePanel({ curve, onCurve }: { curve: Curves | undefined; onCurve: (channel: CurveChannel, points: CurvePoint[] | undefined) => void }) {
  const [channel, setChannel] = useState<CurveChannel>("rgb"), [active, setActive] = useState<number | null>(null);
  const boxRef = useRef<SVGSVGElement>(null), drag = useRef<Drag | null>(null);
  const points = curve?.[channel] ?? STRAIGHT;
  const path = curveLine(points, 129).map((y, i) => `${i ? "L" : "M"}${((i / 128) * 255).toFixed(1)},${(255 - y).toFixed(1)}`).join("");
  const commit = (next: CurvePoint[]) => onCurve(channel, next);
  const at = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect(), span = 255 + VIEW_PAD * 2;
    return { x: ((e.clientX - r.left) / r.width) * span - VIEW_PAD, y: 255 - (((e.clientY - r.top) / r.height) * span - VIEW_PAD) };
  };

  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (drag.current || e.button > 0) return;
    e.preventDefault();
    const { x, y } = at(e);
    let index = points.findIndex(([px, py]) => Math.hypot(px - x, py - y) < 14), next = points;
    if (index < 0) {
      ({ points: next, index } = addPoint(points, x, y));
      if (index < 0) return;
      commit(next);
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointerId: e.pointerId, index, points: next };
    setActive(index);
  };
  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const from = drag.current;
    if (!from || from.pointerId !== e.pointerId) return;
    const { x, y } = at(e), inner = from.index > 0 && from.index < from.points.length - 1;
    const outside = x < -DROP_DISTANCE || x > 255 + DROP_DISTANCE || y < -DROP_DISTANCE || y > 255 + DROP_DISTANCE;
    commit(inner && outside ? removePoint(from.points, from.index) : movePoint(from.points, from.index, x, y));
  };
  const onUp = (e: ReactPointerEvent<SVGSVGElement>) => { if (drag.current?.pointerId === e.pointerId) drag.current = null; };
  const onPointKey = (index: number) => (e: ReactKeyboardEvent) => {
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); return commit(removePoint(points, index)); }
    const step = e.shiftKey ? 10 : 1;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (!move) return;
    e.preventDefault();
    const [x, y] = points[index]!;
    commit(movePoint(points, index, x + move[0]!, y + move[1]!));
  };

  return (
    <div className="curve" data-testid="curve-panel">
      <div className="curve__head">
        <div className="lr-seg" role="radiogroup" aria-label="Канал кривой">
          {CURVE_CHANNELS.map((id) => (
            <button key={id} type="button" role="radio" className="lr-seg__item" aria-checked={channel === id} aria-label={CHANNEL_META[id].label}
              onClick={() => { setChannel(id); setActive(null); }} data-testid={`curve-channel-${id}`}>
              <i className="curve__swatch" style={{ background: CHANNEL_META[id].color }} aria-hidden />
              {CHANNEL_META[id].short}
              {curve?.[id] && <i className="editor__dot" aria-label="есть изменения" />}
            </button>
          ))}
        </div>
        <button type="button" className="lr-link" disabled={!curve?.[channel]} onClick={() => onCurve(channel, undefined)} data-testid="curve-reset">Прямая</button>
      </div>
      <svg ref={boxRef} className="curve__box" viewBox={`${-VIEW_PAD} ${-VIEW_PAD} ${255 + VIEW_PAD * 2} ${255 + VIEW_PAD * 2}`} role="group"
        aria-label={`Кривая, канал «${CHANNEL_META[channel].label}»: щёлкните, чтобы добавить точку, и тяните её`}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} data-testid="curve-box">
        <rect x={0} y={0} width={255} height={255} className="curve__field" />
        {[64, 128, 191].map((v) => <g key={v} className="curve__grid"><line x1={v} y1={0} x2={v} y2={255} /><line x1={0} y1={v} x2={255} y2={v} /></g>)}
        <line x1={0} y1={255} x2={255} y2={0} className="curve__diagonal" />
        <path d={path} className="curve__line" style={{ stroke: CHANNEL_META[channel].color }} />
        {points.map(([x, y], index) => (
          <circle key={`${index}-${points.length}`} cx={x} cy={255 - y} r={7} className="curve__point" data-active={active === index || undefined}
            tabIndex={0} role="slider" aria-label={index === 0 ? "Чёрная точка" : index === points.length - 1 ? "Белая точка" : `Точка ${index}`}
            aria-valuemin={0} aria-valuemax={255} aria-valuenow={y} aria-valuetext={`вход ${x}, выход ${y}`}
            onFocus={() => setActive(index)} onKeyDown={onPointKey(index)} onDoubleClick={() => commit(removePoint(points, index))} data-testid={`curve-point-${index}`} />
        ))}
      </svg>
    </div>
  );
}
