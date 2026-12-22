import { BACKGROUND_LABEL, LAYERS_LABEL, PROCESS_LABEL } from "@shared/api/image-edit";
import { CROP_LABEL } from "@shared/api/crop";
import { GLOBAL_CONTROLS, formatControl } from "@shared/photo-edit/controls";
import { LOOKS } from "@shared/photo-edit/look-list";
import type { Annotation } from "@shared/photo-edit/annotations";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

export const editLabelOf = (kind: "color" | "crop" | "layers" | "background"): string =>
  kind === "color" ? PROCESS_LABEL : kind === "layers" ? LAYERS_LABEL : kind === "background" ? BACKGROUND_LABEL : CROP_LABEL;

const plural = new Intl.PluralRules("ru");
const NOTE_WORDS: Record<Annotation["kind"], Record<"one" | "few" | "many", string>> = {
  arrow: { one: "стрелка", few: "стрелки", many: "стрелок" },
  rect: { one: "рамка", few: "рамки", many: "рамок" },
  text: { one: "подпись", few: "подписи", many: "подписей" },
};

function notesSummary(notes: readonly Annotation[]): string {
  return (["arrow", "rect", "text"] as const)
    .map((kind) => {
      const count = notes.filter((note) => note.kind === kind).length;
      const form = plural.select(count);
      return count ? `${count} ${NOTE_WORDS[kind][form === "one" || form === "few" ? form : "many"]}` : "";
    })
    .filter(Boolean)
    .join(", ");
}

export function recipeRows(input: EditRecipe): { id: string; label: string; value: string }[] {
  const recipe = normalizeRecipe(input);
  const rows: { id: string; label: string; value: string }[] = [];
  if (recipe.look) rows.push({ id: "look", label: "Стиль", value: `${LOOKS.find((look) => look.id === recipe.look!.id)!.label}, ${recipe.look.amount} %` });
  for (const control of GLOBAL_CONTROLS) {
    const value = recipe.global?.[control.id];
    if (value !== undefined) rows.push({ id: control.id, label: control.label, value: formatControl(control, value) });
  }
  if (recipe.curve) rows.push({ id: "curve", label: "Кривая", value: "изменена" });
  if (recipe.mixer) rows.push({ id: "mixer", label: "По оттенкам", value: "изменено" });
  if (recipe.grading) rows.push({ id: "grading", label: "Тонирование", value: "есть" });
  if (recipe.masks) rows.push({ id: "masks", label: "Выделения", value: String(recipe.masks.length) });
  if (recipe.annotations) rows.push({ id: "annotations", label: "Пометки", value: notesSummary(recipe.annotations) });
  return rows;
}
