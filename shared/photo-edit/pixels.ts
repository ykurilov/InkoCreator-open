// Общие типы движка редактора: пиксели и гистограмма. Считает их движок (этапы 1 и 2),
// показывает интерфейс (этап 3), сервер получает сводку.

/** Пиксели 8 бит: RGB или RGBA, строка за строкой. */
export type Pixels = { data: Uint8Array | Uint8ClampedArray; width: number; height: number; channels: 3 | 4 };

/** Гистограмма результата: 256 корзин на канал и яркость; доли выбитых в чёрное и белое (0–1). */
export type Histogram = {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  clippedDark: number;
  clippedLight: number;
};

/** Маска выделения нейросетью: 8 бит, 255 — выделено полностью. Обычно длинная сторона 1024. */
export type AreaMaskImage = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
