import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { CropFrame } from "@shared/crop";
import type { BrushStroke, MaskShape, Point } from "@shared/photo-edit/recipe";
import { toSource } from "./geometry";
import { extendStroke } from "./mask-draft";

export type BrushSettings = { size: number; feather: number; flow: number; erase: boolean };
export type Zoom = { scale: number; x: number; y: number };
export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };

type Size = { width: number; height: number };
type Handle = "from" | "to" | "line" | "center" | "rx" | "ry" | "angle";
type Drag = { pointerId: number; handle: Handle; start: Point; shape: MaskShape };
type Pinch = { start: Zoom; distance: number; mid: Point };

const HANDLE_PX = 9, HIT_PX = 22;
const rad = (deg: number) => (deg * Math.PI) / 180;

export function MaskOverlay({
  part, size, frame, brush, phone, zoom, onZoom, onShape, onStroke,
}: {
  part: MaskShape | null; size: Size; frame: CropFrame; brush: BrushSettings; phone: boolean;
  zoom: Zoom; onZoom: (zoom: Zoom) => void; onShape: (shape: MaskShape) => void; onStroke: (stroke: BrushStroke) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<Pinch | null>(null);
  const [stroke, setStroke] = useState<BrushStroke | null>(null);
  const strokeRef = useRef<BrushStroke | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);

  const long = Math.max(size.width, size.height), aspect = size.width / size.height;
  const rect = svgRef.current?.getBoundingClientRect();
  const scale = rect && rect.width ? frame.width / rect.width : 1;
  const sourceOf = (e: { clientX: number; clientY: number }) => toSource({ x: e.clientX, y: e.clientY }, svgRef.current!.getBoundingClientRect(), frame, size);
  const px = (p: Point) => ({ x: p.x * size.width, y: p.y * size.height });
  const brushing = part?.kind === "brush";
  const setLiveStroke = (next: BrushStroke | null) => { strokeRef.current = next; setStroke(next); };
  const twoPoints = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? { distance: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } } : null;
  };

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    e.stopPropagation();
    if (e.button > 0) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
    if (phone && pointers.current.size === 2) {
      const pair = twoPoints();
      if (!pair) return;
      setLiveStroke(null);
      drag.current = null;
      return void (pinch.current = { start: zoom, ...pair });
    }
    if (pointers.current.size > 1) return;
    const handle = (e.target as Element).getAttribute?.("data-handle") as Handle | null;
    if (handle && part) return void (drag.current = { pointerId: e.pointerId, handle, start: sourceOf(e), shape: part });
    if (brushing) {
      const pt = sourceOf(e);
      setLiveStroke({ points: [pt.x, pt.y], size: brush.size, feather: brush.feather, flow: brush.flow, ...(brush.erase ? { erase: true } : {}) });
    }
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current) {
      const pair = twoPoints();
      if (!pair) return;
      const from = pinch.current;
      const nextScale = Math.min(6, Math.max(1, (from.start.scale * pair.distance) / Math.max(1, from.distance)));
      return onZoom(nextScale === 1 ? NO_ZOOM : { scale: nextScale, x: from.start.x + pair.mid.x - from.mid.x, y: from.start.y + pair.mid.y - from.mid.y });
    }
    const point = sourceOf(e);
    if (brushing && e.pointerType !== "touch") setCursor(point);
    if (strokeRef.current) {
      const next = extendStroke(strokeRef.current, point, aspect);
      if (next !== strokeRef.current) setLiveStroke(next);
      return;
    }
    const active = drag.current;
    if (active && active.pointerId === e.pointerId) onShape(moveHandle(active, point, size));
  };

  const onPointerEnd = (e: ReactPointerEvent<SVGSVGElement>) => {
    pointers.current.delete(e.pointerId);
    if (pinch.current) { if (pointers.current.size < 2) pinch.current = null; return; }
    if (drag.current?.pointerId === e.pointerId) drag.current = null;
    if (strokeRef.current && e.type === "pointerup") onStroke(strokeRef.current);
    setLiveStroke(null);
  };

  const handle = (id: Handle, at: Point, label: string, big = false) => {
    const p = px(at);
    return (
      <g key={id}>
        <circle className="mask-overlay__hit" cx={p.x} cy={p.y} r={HIT_PX * scale} data-handle={id} aria-label={label} data-testid={`mask-handle-${id}`} />
        <circle className="mask-overlay__handle" cx={p.x} cy={p.y} r={(big ? HANDLE_PX + 2 : HANDLE_PX) * scale} style={{ strokeWidth: 2 * scale }} pointerEvents="none" />
      </g>
    );
  };

  const lineStyle = { strokeWidth: 1.5 * scale };
  const shapes = () => {
    if (!part) return null;
    if (part.kind === "linear") {
      const from = px(part.from), to = px(part.to), dx = to.x - from.x, dy = to.y - from.y, len = Math.hypot(dx, dy) || 1;
      const nx = (-dy / len) * long * 2, ny = (dx / len) * long * 2;
      const mid = { x: (part.from.x + part.to.x) / 2, y: (part.from.y + part.to.y) / 2 };
      return (
        <>
          {([[from, "a", false], [px(mid), "m", true], [to, "b", false]] as const).map(([p, key, soft]) => (
            <line key={key} x1={p.x - nx} y1={p.y - ny} x2={p.x + nx} y2={p.y + ny} className={`mask-overlay__line${soft ? " mask-overlay__line--soft" : ""}`} style={lineStyle} />
          ))}
          <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} className="mask-overlay__line" style={lineStyle} />
          {handle("line", mid, "Сдвинуть градиент", true)}
          {handle("from", part.from, "Где действует в полную силу")}
          {handle("to", part.to, "Где действие заканчивается")}
        </>
      );
    }
    if (part.kind === "radial") {
      const c = px(part.center), rx = part.rx * long, ry = part.ry * long, a = rad(part.angle);
      const at = (u: number, v: number) => ({ x: (c.x + u * Math.cos(a) - v * Math.sin(a)) / size.width, y: (c.y + u * Math.sin(a) + v * Math.cos(a)) / size.height });
      const inner = 1 - part.feather / 100, rot = `rotate(${part.angle} ${c.x} ${c.y})`;
      return (
        <>
          <ellipse cx={c.x} cy={c.y} rx={rx} ry={ry} transform={rot} className="mask-overlay__line" style={lineStyle} />
          {inner > 0.02 && <ellipse cx={c.x} cy={c.y} rx={rx * inner} ry={ry * inner} transform={rot} className="mask-overlay__line mask-overlay__line--soft" style={lineStyle} />}
          {handle("center", part.center, "Сдвинуть круг", true)}
          {handle("rx", at(rx, 0), "Ширина круга")}
          {handle("ry", at(0, -ry), "Высота круга")}
          {handle("angle", at(0, -ry - 36 * scale), "Повернуть круг")}
        </>
      );
    }
    return null;
  };

  const brushPoints = stroke ? Array.from({ length: stroke.points.length / 2 }, (_, i) => `${stroke.points[i * 2]! * size.width},${stroke.points[i * 2 + 1]! * size.height}`).join(" ") : "";

  return (
    <svg ref={svgRef} className={`mask-overlay${brushing ? " mask-overlay--brush" : ""}`} viewBox={`${frame.left} ${frame.top} ${frame.width} ${frame.height}`}
      preserveAspectRatio="none" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      onPointerLeave={() => setCursor(null)} onContextMenu={(e) => e.preventDefault()} data-testid="mask-overlay">
      {shapes()}
      {stroke && <polyline points={brushPoints} className={`mask-overlay__stroke${stroke.erase ? " mask-overlay__stroke--erase" : ""}`} style={{ strokeWidth: stroke.size * long }} data-testid="mask-stroke-live" />}
      {brushing && cursor && (
        <>
          <circle cx={cursor.x * size.width} cy={cursor.y * size.height} r={(brush.size * long) / 2} className="mask-overlay__cursor" style={lineStyle} />
          <circle cx={cursor.x * size.width} cy={cursor.y * size.height} r={((brush.size * long) / 2) * (1 - brush.feather / 100)} className="mask-overlay__cursor mask-overlay__cursor--inner" style={{ strokeWidth: scale }} />
        </>
      )}
    </svg>
  );
}

function moveHandle(drag: Drag, point: Point, size: Size): MaskShape {
  const { shape, handle, start } = drag;
  const clamp = (v: number) => Math.min(1.5, Math.max(-0.5, v));
  const shift = (p: Point) => ({ x: clamp(p.x + point.x - start.x), y: clamp(p.y + point.y - start.y) });
  if (shape.kind === "linear") {
    if (handle === "from") return { ...shape, from: { x: clamp(point.x), y: clamp(point.y) } };
    if (handle === "to") return { ...shape, to: { x: clamp(point.x), y: clamp(point.y) } };
    return { ...shape, from: shift(shape.from), to: shift(shape.to) };
  }
  if (shape.kind === "radial") {
    if (handle === "center") return { ...shape, center: shift(shape.center) };
    const long = Math.max(size.width, size.height);
    const vx = (point.x - shape.center.x) * size.width, vy = (point.y - shape.center.y) * size.height;
    if (handle === "angle") return { ...shape, angle: Math.round((Math.atan2(vy, vx) * 180) / Math.PI + 90) };
    const a = rad(shape.angle), share = (d: number) => Math.min(2, Math.max(0.01, Math.abs(d) / long));
    return handle === "rx" ? { ...shape, rx: share(vx * Math.cos(a) + vy * Math.sin(a)) } : { ...shape, ry: share(-vx * Math.sin(a) + vy * Math.cos(a)) };
  }
  return shape;
}
