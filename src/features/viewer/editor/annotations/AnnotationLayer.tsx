import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { CropFrame } from "@shared/crop";
import type { AnnotationFont } from "@shared/photo-edit/annotation-text";
import { annotationBounds, annotationPaths, pathAttributes, type Annotation, type AnnotationPath, type AnnotationPoint, type ImageSize } from "@shared/photo-edit/annotations";
import { toSource } from "../masks/geometry";
import { createNote, degenerate, dragHandle, handlesOf, hitNote, moveNote, tooSmall, type NoteHandle } from "./annotation-draft";
import type { AnnotationsController } from "./useAnnotations";
import "./annotations.css";

const HANDLE_PX = 8, HIT_PX = 22, REACH_PX = { mouse: 8, touch: 18 };
const REACT_NAMES: Record<string, string> = { "stroke-width": "strokeWidth", "stroke-linejoin": "strokeLinejoin", "stroke-linecap": "strokeLinecap" };
type Drag =
  | { kind: "move"; pointerId: number; id: string; start: AnnotationPoint; note: Annotation }
  | { kind: "handle"; pointerId: number; id: string; handle: NoteHandle; note: Annotation }
  | { kind: "draw"; pointerId: number; from: AnnotationPoint; to: AnnotationPoint };

function PathView({ path }: { path: AnnotationPath }) {
  return <path {...Object.fromEntries(Object.entries(pathAttributes(path)).map(([k, v]) => [REACT_NAMES[k] ?? k, v]))} />;
}

export function AnnotationView({ notes, image, view, font }: { notes: readonly Annotation[]; image: ImageSize; view: CropFrame; font: AnnotationFont | null }) {
  if (!notes.length) return null;
  return (
    <svg className="annot-layer annot-layer--clip" viewBox={`${view.left} ${view.top} ${view.width} ${view.height}`} preserveAspectRatio="none" aria-hidden data-testid="annotation-view">
      {notes.map((note) => annotationPaths(note, image, font).map((path, i) => <PathView key={`${note.id}-${i}`} path={path} />))}
    </svg>
  );
}

export function AnnotationLayer({ c }: { c: AnnotationsController }) {
  const { image, frame, font, notes, selected } = c;
  const svgRef = useRef<SVGSVGElement>(null), drag = useRef<Drag | null>(null), textFocus = useRef(false);
  const [draft, setDraft] = useState<Annotation | null>(null), [scale, setScale] = useState(1);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const measure = () => { const w = svg.getBoundingClientRect().width; if (w) setScale(frame.width / w); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [frame.width]);

  const sourceOf = (e: { clientX: number; clientY: number }) => toSource({ x: e.clientX, y: e.clientY }, svgRef.current!.getBoundingClientRect(), frame, image);
  const update = (id: string, next: Annotation) => c.live((list) => list.map((n) => (n.id === id ? next : n)));

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    e.stopPropagation();
    e.preventDefault();
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
    if (e.button > 0 || drag.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const point = sourceOf(e);
    const handle = (e.target as Element).getAttribute?.("data-handle") as NoteHandle | null;
    if (handle && selected) { drag.current = { kind: "handle", pointerId: e.pointerId, id: selected.id, handle, note: selected }; return c.begin(); }
    const hit = hitNote(notes, { x: point.x * image.width, y: point.y * image.height }, image, font, (e.pointerType === "touch" ? REACH_PX.touch : REACH_PX.mouse) * scale);
    if (hit) { c.select(hit); drag.current = { kind: "move", pointerId: e.pointerId, id: hit, start: point, note: notes.find((n) => n.id === hit)! }; return c.begin(); }
    drag.current = { kind: "draw", pointerId: e.pointerId, from: point, to: point };
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const point = sourceOf(e);
    if (active.kind === "move") update(active.id, moveNote(active.note, point.x - active.start.x, point.y - active.start.y));
    else if (active.kind === "handle") { const next = dragHandle(active.note, active.handle, point); if (!degenerate(next)) update(active.id, next); }
    else {
      active.to = point;
      const note = c.tool !== "text" && !c.full && !tooSmall(active.from, point, image, scale) ? createNote(c.tool, active.from, point, c.style, frame, image, notes) : null;
      setDraft(note && !degenerate(note) ? note : null);
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== e.pointerId) return;
    drag.current = null;
    setDraft(null);
    if (active.kind !== "draw") return c.end();
    if (e.type !== "pointerup") return;
    if (c.tool === "text") { c.add("text", active.from, active.from); textFocus.current = true; }
    else if (tooSmall(active.from, active.to, image, scale) || degenerate(createNote(c.tool, active.from, active.to, c.style, frame, image, notes))) c.select(null);
    else c.add(c.tool, active.from, active.to);
  };

  const shown = draft ? [...notes, draft] : notes;
  const box = selected ? annotationBounds(selected, image, font) : null, pad = 4 * scale;
  const emptyText = selected?.kind === "text" && !selected.text.trim() ? selected : null;
  const viewBox = `${frame.left} ${frame.top} ${frame.width} ${frame.height}`;

  return (
    <svg ref={svgRef} className={`annot-layer annot-layer--edit annot-layer--${c.tool}`} viewBox={viewBox} preserveAspectRatio="none"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      onClick={() => { if (textFocus.current) { textFocus.current = false; c.textInput.current?.focus({ preventScroll: true }); } }}
      onContextMenu={(e) => e.preventDefault()} data-testid="annotation-layer">
      <svg x={frame.left} y={frame.top} width={frame.width} height={frame.height} viewBox={viewBox} overflow="hidden">
        {shown.map((note) => (
          <g key={note.id} data-testid={`annotation-note-${note.kind}`}>
            {annotationPaths(note, image, font).map((path, i) => <PathView key={i} path={path} />)}
          </g>
        ))}
      </svg>
      {emptyText && (
        <rect className="annot-layer__box" x={emptyText.at.x * image.width} y={emptyText.at.y * image.height}
          width={emptyText.size * Math.max(image.width, image.height) * 3} height={emptyText.size * Math.max(image.width, image.height) * 1.2} />
      )}
      {box && !emptyText && (
        <rect className="annot-layer__box" x={box.left - pad} y={box.top - pad} width={box.right - box.left + pad * 2} height={box.bottom - box.top + pad * 2} data-testid="annotation-selected" />
      )}
      {selected && handlesOf(selected).map(({ id, point }) => {
        const x = point.x * image.width, y = point.y * image.height;
        return (
          <g key={id}>
            <circle className="annot-layer__hit" cx={x} cy={y} r={HIT_PX * scale} data-handle={id} data-testid={`annotation-handle-${id}`} />
            <circle className="annot-layer__handle" cx={x} cy={y} r={HANDLE_PX * scale} style={{ strokeWidth: 2 * scale }} pointerEvents="none" />
          </g>
        );
      })}
    </svg>
  );
}
