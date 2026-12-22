import type { Plugin } from "vite";

/**
 * Начертания значков Phosphor, которые рисует приложение. «Одуванчик» разрешает только regular и fill
 * (fill — активный пункт и «Стоп»), остальные четыре начертания в первом куске кода — мёртвый вес.
 * Понадобится новое начертание — добавить сюда, иначе значок выйдет пустым.
 */
export const PHOSPHOR_WEIGHTS_IN_USE = ["regular", "fill"] as const;

const DEFS_FILE = /@phosphor-icons\/react\/dist\/defs\/[^/]+\.es\.js$/;
const WEIGHTS_MAP = /new Map\(\[\n([\s\S]*)\n\]\);/;
const ENTRY_START = /,\n(?=  \[\n    ")/;
const ENTRY_WEIGHT = /^  \[\n    "(\w+)",/;

/** Оставляет в описании значка только нужные начертания. Файл чужого вида возвращает как есть. */
export function keepPhosphorWeights(code: string, weights: readonly string[] = PHOSPHOR_WEIGHTS_IN_USE): string {
  const map = WEIGHTS_MAP.exec(code);
  if (!map?.[1]) return code;
  const entries = map[1].split(ENTRY_START);
  const kept = entries.filter((entry) => weights.includes(ENTRY_WEIGHT.exec(entry)?.[1] ?? ""));
  if (kept.length === entries.length || kept.length === 0) return code;
  return code.replace(map[0], `new Map([\n${kept.join(",\n")}\n]);`);
}

/** Плагин сборки: вырезает неиспользуемые начертания из каждого значка Phosphor. */
export function phosphorWeights(): Plugin {
  return {
    name: "phosphor-weights",
    apply: "build",
    transform(code, id) {
      if (!DEFS_FILE.test(id)) return null;
      const stripped = keepPhosphorWeights(code);
      return stripped === code ? null : { code: stripped, map: null };
    },
  };
}
