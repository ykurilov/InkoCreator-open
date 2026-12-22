import { z } from "zod";
import {
  BRUSH_SIZE, CURVE_CHANNELS, CURVE_MAX_POINTS, GLOBAL_CONTROLS, GRADING_CONTROLS, GRADING_WHEELS,
  HUES, LOCAL_CONTROLS, MAX_MASKS, MAX_MASK_PARTS, MAX_STROKE_POINTS, MAX_STROKES,
  MIXER_CHANNELS, WHEEL_CHANNELS, type ControlSpec,
} from "../photo-edit/controls.ts";
import { ANNOTATION_COLOR_IDS, LINE_WIDTH, MAX_ANNOTATIONS, MAX_TEXT_LENGTH, MAX_TEXT_LINES, TEXT_SIZE, textLines } from "../photo-edit/annotations.ts";
import { LOOK_IDS } from "../photo-edit/look-list.ts";

// Проверка рецепта правки на входе (POST /api/image-edits).

const controlSchema = (c: ControlSpec) =>
  z.number().int().min(c.min).max(c.max).optional()
    .describe(`${c.label}: ${c.min} — ${c.low}, ${c.max} — ${c.high}${c.neutral ? `; ${c.neutral} — без изменений` : ""}`);

const controlsSchema = (controls: readonly ControlSpec[]) =>
  z.object(Object.fromEntries(controls.map((c) => [c.id, controlSchema(c)])) as Record<string, ReturnType<typeof controlSchema>>);

const optionalMap = <S extends z.ZodTypeAny>(keys: readonly string[], schema: S) =>
  Object.fromEntries(keys.map((k) => [k, schema.optional()])) as Record<string, z.ZodOptional<S>>;

export const adjustmentsSchema = controlsSchema(GLOBAL_CONTROLS);
export const localAdjustmentsSchema = controlsSchema(LOCAL_CONTROLS);

// Не z.tuple: даёт устаревшее `items: [..]`, которое отвергают строгие провайдеры (DeepSeek).
const curvePointSchema = z.array(z.number().int().min(0).max(255)).length(2) as unknown as z.ZodType<[number, number]>;
export const curvePointsSchema = z.array(curvePointSchema).min(2).max(CURVE_MAX_POINTS);
export const curvesSchema = z.object(optionalMap(CURVE_CHANNELS, curvePointsSchema));
export const mixerSchema = z.object(optionalMap(HUES.map((h) => h.id), controlsSchema(MIXER_CHANNELS)));
export const gradingSchema = z.object({
  ...optionalMap(GRADING_WHEELS.map((w) => w.id), controlsSchema(WHEEL_CHANNELS)),
  ...(Object.fromEntries(GRADING_CONTROLS.map((c) => [c.id, controlSchema(c)])) as Record<string, ReturnType<typeof controlSchema>>),
});

const fraction = z.number().min(0).max(1);
const pointSchema = z.object({ x: z.number().min(-1).max(2), y: z.number().min(-1).max(2) });
const level100 = z.number().int().min(0).max(100);

export const brushStrokeSchema = z.object({
  points: z.array(fraction).min(2).max(MAX_STROKE_POINTS * 2),
  size: z.number().min(BRUSH_SIZE.min).max(BRUSH_SIZE.max),
  feather: level100,
  flow: level100,
  erase: z.boolean().optional(),
});

const op = z.enum(["add", "subtract", "intersect"]);
export const maskPartSchema = z.discriminatedUnion("kind", [
  z.object({ op, kind: z.literal("ai"), area: z.enum(["sky", "subject", "background"]), maskId: z.uuid() }),
  z.object({ op, kind: z.literal("brush"), strokes: z.array(brushStrokeSchema).min(1).max(MAX_STROKES) }),
  z.object({ op, kind: z.literal("linear"), from: pointSchema, to: pointSchema }),
  z.object({ op, kind: z.literal("radial"), center: pointSchema, rx: z.number().gt(0).max(2), ry: z.number().gt(0).max(2), angle: z.number().int().min(-180).max(180), feather: level100, inside: z.boolean() }),
]);

export const maskSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().max(60).optional(),
  invert: z.boolean().optional(),
  amount: level100.optional(),
  local: localAdjustmentsSchema,
  parts: z.array(maskPartSchema).min(1).max(MAX_MASK_PARTS),
});

const notePoint = z.object({ x: fraction, y: fraction });
const noteId = z.string().min(1).max(40);
const noteColor = z.enum(ANNOTATION_COLOR_IDS);
const lineWidth = z.number().min(LINE_WIDTH.min).max(LINE_WIDTH.max);
export const annotationSchema = z.discriminatedUnion("kind", [
  z.object({ id: noteId, kind: z.literal("arrow"), from: notePoint, to: notePoint, color: noteColor, width: lineWidth }),
  z.object({ id: noteId, kind: z.literal("rect"), from: notePoint, to: notePoint, color: noteColor, width: lineWidth }),
  z.object({
    id: noteId,
    kind: z.literal("text"),
    at: notePoint,
    text: z.string().max(MAX_TEXT_LENGTH).refine((t) => textLines(t).length <= MAX_TEXT_LINES, { message: `Не больше ${MAX_TEXT_LINES} строк` }),
    color: noteColor,
    size: z.number().min(TEXT_SIZE.min).max(TEXT_SIZE.max),
  }),
]);

export const editRecipeSchema = z.object({
  v: z.literal(2),
  look: z.object({ id: z.enum(LOOK_IDS), amount: level100 }).optional(),
  global: adjustmentsSchema.optional(),
  curve: curvesSchema.optional(),
  mixer: mixerSchema.optional(),
  grading: gradingSchema.optional(),
  masks: z.array(maskSchema).max(MAX_MASKS).optional(),
  annotations: z.array(annotationSchema).max(MAX_ANNOTATIONS).optional(),
});
