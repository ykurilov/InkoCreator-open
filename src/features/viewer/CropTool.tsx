import { useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { FeedItem } from "@shared/api/feed";
import { CROP_ASPECTS, aspectRatioOf, type CropAspectId, type CropFrame } from "@shared/crop";
import { AspectShape } from "@/features/prompt-bar/MobileSettings";
import { cropFrameOf } from "./crop";
import { moveFrame, resizeFrame, withAspect, type CropHandle } from "./crop-frame";

const HANDLES: CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const KEY_STEP = 0.01;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

type Drag = { pointerId: number; handle: CropHandle | "move"; x: number; y: number; start: CropFrame };
const percent = (value: number, of: number) => `${(value / of) * 100}%`;

export function CropStage({ item, frame, aspect, onFrame, picture }: { item: FeedItem; frame: CropFrame; aspect: CropAspectId; onFrame: (frame: CropFrame) => void; picture: ReactNode }) {
  const image = { width: item.width, height: item.height };
  const ratio = aspectRatioOf(aspect, image);
  const stageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);

  const onDown = (handle: CropHandle | "move") => (event: ReactPointerEvent<HTMLElement>) => {
    if (drag.current || event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, handle, x: event.clientX, y: event.clientY, start: frame };
  };
  const onMove = (event: ReactPointerEvent<HTMLElement>) => {
    const from = drag.current;
    if (!from || from.pointerId !== event.pointerId) return;
    const rect = stageRef.current!.getBoundingClientRect();
    const dx = ((event.clientX - from.x) / rect.width) * image.width;
    const dy = ((event.clientY - from.y) / rect.height) * image.height;
    onFrame(from.handle === "move" ? moveFrame(from.start, dx, dy, image) : resizeFrame(from.start, from.handle, dx, dy, ratio, image));
  };
  const onUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };
  const onBoxKey = (event: ReactKeyboardEvent) => {
    const step = ARROWS[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    onFrame(moveFrame(frame, step[0] * image.width * KEY_STEP, step[1] * image.height * KEY_STEP, image));
  };

  const box: CSSProperties = {
    left: percent(frame.left, image.width),
    top: percent(frame.top, image.height),
    width: percent(frame.width, image.width),
    height: percent(frame.height, image.height),
  };

  return (
    <div ref={stageRef} className="crop__frame" style={{ ["--crop-ratio" as string]: item.width / item.height, aspectRatio: `${item.width} / ${item.height}` } as CSSProperties}>
      {picture}
      <div className="crop__shade" aria-hidden><i style={box} /></div>
      <div
        className="crop__box"
        style={box}
        tabIndex={0}
        role="group"
        aria-label="Рамка кадра: тяните углы и края, двигайте целиком"
        onPointerDown={onDown("move")}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onKeyDown={onBoxKey}
        data-testid="crop-box"
      >
        <i className="crop__grid" aria-hidden />
        {HANDLES.map((handle) => (
          <span
            key={handle}
            className={`crop__handle crop__handle--${handle}`}
            onPointerDown={onDown(handle)}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            data-testid={`crop-handle-${handle}`}
            aria-hidden
          />
        ))}
      </div>
    </div>
  );
}

export function CropControls({ item, frame, aspect, onAspect }: { item: FeedItem; frame: CropFrame; aspect: CropAspectId; onAspect: (aspect: CropAspectId, frame: CropFrame) => void }) {
  const image = { width: item.width, height: item.height };
  const exact = cropFrameOf(item, frame);
  return (
    <>
      <div className="crop__aspects" role="group" aria-label="Пропорции">
        <span className="crop__label yk-mono-label">Пропорции</span>
        <div className="settings-choices settings-choices--chips crop__chips">
          {CROP_ASPECTS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="settings-chip"
              aria-pressed={aspect === option.id}
              onClick={() => onAspect(option.id, withAspect(frame, aspectRatioOf(option.id, image), image))}
              data-testid={`crop-aspect-${option.id}`}
            >
              <AspectShape value={option.id === "original" ? `${item.width}:${item.height}` : option.id} />
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <p className="crop__size" data-testid="crop-size">
        {exact ? <>Кадр <strong>{exact.width} × {exact.height}</strong></> : "Рамка слишком маленькая"}
      </p>
    </>
  );
}
