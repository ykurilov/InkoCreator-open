import type { MaskArea } from "../api/image-masks.ts";

// Ползунки редактора: один список для экрана, сервера и проверки запросов.

export type ControlSpec = {
  id: string;
  label: string;
  min: number;
  max: number;
  neutral: number;
  low: string;
  high: string;
  divisor?: number;
};

export const SECTIONS = [
  { id: "light", label: "Свет" },
  { id: "color", label: "Цвет" },
  { id: "detail", label: "Детали" },
  { id: "effects", label: "Эффекты" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

const pm = <const Id extends string>(id: Id, label: string, low: string, high: string) => ({ id, label, min: -100, max: 100, neutral: 0, low, high }) as const;
const up = <const Id extends string>(id: Id, label: string, max: number, neutral: number, low: string, high: string) => ({ id, label, min: 0, max, neutral, low, high }) as const;

const C = {
  exposure: { id: "exposure", label: "Экспозиция", min: -400, max: 400, neutral: 0, low: "темнее", high: "светлее", divisor: 100 } as const,
  contrast: pm("contrast", "Контраст", "мягче", "контрастнее"),
  highlights: pm("highlights", "Светлые", "приглушить", "ярче"),
  shadows: pm("shadows", "Тени", "глубже", "светлее"),
  whites: pm("whites", "Белые", "приглушить", "ярче"),
  blacks: pm("blacks", "Чёрные", "глубже", "светлее"),
  temperature: pm("temperature", "Тепло", "холоднее", "теплее"),
  tint: pm("tint", "Оттенок", "зеленее", "пурпурнее"),
  saturation: pm("saturation", "Насыщенность", "бледнее", "насыщеннее"),
  texture: pm("texture", "Текстура", "глаже", "фактурнее"),
  clarity: pm("clarity", "Чёткость", "мягче", "объёмнее"),
  dehaze: pm("dehaze", "Дымка", "туманнее", "прозрачнее"),
  noiseReduction: up("noiseReduction", "Шумоподавление", 100, 0, "как есть", "глаже"),
} as const;

export const GLOBAL_CONTROLS = [
  { ...C.exposure, section: "light" },
  { ...C.contrast, section: "light" },
  { ...C.highlights, section: "light" },
  { ...C.shadows, section: "light" },
  { ...C.whites, section: "light" },
  { ...C.blacks, section: "light" },
  { ...C.temperature, section: "color" },
  { ...C.tint, section: "color" },
  { ...pm("vibrance", "Сочность", "бледнее", "сочнее"), section: "color" },
  { ...C.saturation, section: "color" },
  { ...C.texture, section: "detail" },
  { ...C.clarity, section: "detail" },
  { ...C.dehaze, section: "detail" },
  { ...up("sharpness", "Резкость", 150, 0, "как есть", "резче"), section: "detail" },
  { ...C.noiseReduction, section: "detail" },
  { ...up("colorNoiseReduction", "Цветной шум", 100, 0, "как есть", "чище"), section: "detail" },
  { ...pm("vignette", "Виньетка", "темнее края", "светлее края"), section: "effects" },
  { ...up("vignetteMidpoint", "Середина виньетки", 100, 50, "шире", "уже"), section: "effects" },
  { ...up("vignetteFeather", "Мягкость виньетки", 100, 50, "резче край", "мягче край"), section: "effects" },
  { ...up("grain", "Зерно", 100, 0, "нет", "сильнее"), section: "effects" },
  { ...up("grainSize", "Размер зерна", 100, 25, "мельче", "крупнее"), section: "effects" },
  { ...up("grainRoughness", "Неровность зерна", 100, 50, "ровнее", "грубее"), section: "effects" },
] as const satisfies readonly (ControlSpec & { section: SectionId })[];
export type GlobalControlId = (typeof GLOBAL_CONTROLS)[number]["id"];

export const LOCAL_CONTROLS = [
  C.exposure, C.contrast, C.highlights, C.shadows, C.whites, C.blacks,
  C.temperature, C.tint, C.saturation, C.texture, C.clarity, C.dehaze,
  pm("sharpness", "Резкость", "мягче", "резче"),
  C.noiseReduction,
] as const satisfies readonly ControlSpec[];
export type LocalControlId = (typeof LOCAL_CONTROLS)[number]["id"];

export const HUES = [
  { id: "red", label: "Красный" },
  { id: "orange", label: "Оранжевый" },
  { id: "yellow", label: "Жёлтый" },
  { id: "green", label: "Зелёный" },
  { id: "aqua", label: "Бирюзовый" },
  { id: "blue", label: "Синий" },
  { id: "purple", label: "Фиолетовый" },
  { id: "magenta", label: "Пурпурный" },
] as const;
export type HueId = (typeof HUES)[number]["id"];

export const MIXER_CHANNELS = [
  pm("hue", "Оттенок", "к соседнему слева", "к соседнему справа"),
  pm("sat", "Насыщенность", "бледнее", "насыщеннее"),
  pm("lum", "Яркость", "темнее", "светлее"),
] as const satisfies readonly ControlSpec[];
export type MixerChannelId = (typeof MIXER_CHANNELS)[number]["id"];

export const GRADING_WHEELS = [
  { id: "shadows", label: "Тени" },
  { id: "midtones", label: "Полутона" },
  { id: "highlights", label: "Света" },
  { id: "global", label: "Всё фото" },
] as const;
export type GradingWheelId = (typeof GRADING_WHEELS)[number]["id"];

export const WHEEL_CHANNELS = [
  { id: "hue", label: "Оттенок", min: 0, max: 359, neutral: 0, low: "красный", high: "через жёлтый, зелёный, синий — к пурпурному" },
  up("sat", "Насыщенность", 100, 0, "нет", "сильнее"),
  pm("lum", "Яркость", "темнее", "светлее"),
] as const satisfies readonly ControlSpec[];
export type WheelChannelId = (typeof WHEEL_CHANNELS)[number]["id"];

export const GRADING_CONTROLS = [
  up("blending", "Смешивание", 100, 50, "резкие переходы", "плавные переходы"),
  pm("balance", "Баланс", "больше теням", "больше светам"),
] as const satisfies readonly ControlSpec[];
export type GradingControlId = (typeof GRADING_CONTROLS)[number]["id"];

export const CURVE_CHANNELS = ["rgb", "r", "g", "b"] as const;
export type CurveChannel = (typeof CURVE_CHANNELS)[number];
export const CURVE_MAX_POINTS = 16;

export const MAX_MASKS = 8;
export const MAX_MASK_PARTS = 12;
export const MAX_STROKES = 300;
export const MAX_STROKE_POINTS = 2000;
export const BRUSH_SIZE = { min: 0.002, max: 0.5 } as const;

export const AI_AREAS = [
  { id: "sky", label: "Небо" },
] as const;
export type AiArea = (typeof AI_AREAS)[number]["id"];
export const maskAreaOf = (area: AiArea): MaskArea => area;

/** Показ значения: «+12», «−0,35» у экспозиции, «0». */
export function formatControl(control: Pick<ControlSpec, "divisor" | "neutral">, value: number): string {
  const shown = control.divisor ? value / control.divisor : value;
  const text = control.divisor ? Math.abs(shown).toFixed(2).replace(".", ",") : String(Math.abs(shown));
  if (control.neutral !== 0) return String(value);
  return shown > 0 ? `+${text}` : shown < 0 ? `−${text}` : "0";
}
