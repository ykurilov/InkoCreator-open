import type { EditAction } from "@shared/brush-edit";
import type { AiArea } from "@shared/photo-edit/controls";

export type BrushArea = { kind: AiArea; alpha: CanvasImageSource };
export type BrushStroke = { mode: "paint" | "erase"; size: number; points: { x: number; y: number }[]; spent?: boolean; clear?: boolean; area?: BrushArea };
export type BrushZone = BrushStroke["mode"];
export type ZoneOp = { stroke: BrushStroke; op: "add" | "cut" };

export const zoneOfAction = (action: EditAction): BrushZone => (action === "edit" ? "paint" : "erase");

export function zoneOps(strokes: readonly BrushStroke[], zone: BrushZone): ZoneOp[] {
  const ops: ZoneOp[] = [];
  for (const stroke of strokes) {
    if (stroke.clear) {
      if (stroke.mode === zone && !stroke.spent) ops.push({ stroke, op: "cut" });
    } else if (stroke.mode !== zone) ops.push({ stroke, op: "cut" });
    else if (!stroke.spent) ops.push({ stroke, op: "add" });
  }
  return ops;
}

export const spendZone = (strokes: readonly BrushStroke[], zone: BrushZone): BrushStroke[] =>
  strokes.map((stroke) => (stroke.mode === zone && !stroke.spent ? { ...stroke, spent: true } : stroke));

export type BrushPlan = {
  main: EditAction;
  editEnabled: boolean;
  removeEnabled: boolean;
  promptNeeded: boolean;
  hint: string | null;
  editWhole: boolean;
  closesAfter: (action: EditAction) => boolean;
};

export function brushPlan({
  painted, erased, hasPrompt, noted = false,
}: {
  painted: boolean;
  erased: boolean;
  hasPrompt: boolean;
  noted?: boolean;
}): BrushPlan {
  const shown = painted || noted;
  const editEnabled = shown ? hasPrompt || noted : hasPrompt && !erased;
  const marked = painted ? "закрашенного" : "отмеченного";
  const hint =
    !shown && !erased
      ? hasPrompt ? null : "Напишите, что сделать, — изменится вся картинка. Или покажите место: закрасьте кистью, обведите рамкой, укажите стрелкой. Что убрать — сотрите ластиком"
      : !shown && hasPrompt
        ? "«Убрать» текст не читает. Чтобы изменить по тексту, закрасьте, что изменить, или очистите стёртое — изменится вся картинка"
        : shown && erased
          ? `«Убрать» — для стёртого, «Изменить» — для ${marked}${editEnabled ? "" : " (напишите, что сделать)"}`
          : shown && !hasPrompt
            ? noted
              ? "Можно не писать, что сделать: нейросеть сделает, что показано пометками"
              : "Напишите, что сделать в закрашенном"
            : null;
  return {
    main: erased && !editEnabled ? "remove" : "edit",
    editEnabled,
    removeEnabled: erased,
    promptNeeded: shown,
    hint,
    editWhole: !painted && !noted,
    closesAfter: (action) => (action === "edit" ? !erased : !shown),
  };
}
