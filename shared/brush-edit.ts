// «Править кистью»: отправка правки модели и расчёт цены (единая логика экрана и сервера).
import { findModel, type Aspect, type PublicModel, type Resolution } from "./catalog.ts";
import type { Annotation } from "./photo-edit/annotations.ts";
import { priceOf, type PriceTable } from "./price-calc.ts";

export const EDIT_SERVICE_IMAGES = 2;
export type EditAction = "edit" | "remove";
export const REMOVE_LABEL = "Убрать выделенное";
export const NOTES_LABEL = "Сделать, как показано пометками";

type NotesOnlyAsk = { action?: EditAction; notes?: readonly Annotation[]; notesOnly?: boolean; whole?: boolean };
const sendsNotesOnly = (ask: NotesOnlyAsk) => !!ask.notesOnly && ask.action !== "remove" && !!ask.notes?.length;
export const editsWhole = (ask: NotesOnlyAsk) => !!ask.whole && ask.action !== "remove" && !ask.notes?.length;
export const editServiceImages = (ask: NotesOnlyAsk = {}) => (sendsNotesOnly(ask) || editsWhole(ask) ? 1 : EDIT_SERVICE_IMAGES);

export function editBlockerOf(model: Pick<PublicModel, "name" | "maxReferences">): string | null {
  return model.maxReferences >= EDIT_SERVICE_IMAGES ? null : `${model.name} не умеет править по картинке — выберите другую модель`;
}

export function editAspectOf(model: Pick<PublicModel, "aspects">, width: number, height: number): Aspect {
  const target = Math.log(width / height);
  const dist = (aspect: Aspect) => {
    const [w, h] = aspect.split(":").map(Number) as [number, number];
    return Math.abs(Math.log(w / h) - target);
  };
  return model.aspects.reduce((best, a) => (dist(a) < dist(best) ? a : best));
}

const NOTES_TASK = "Make the changes that the marks show.";
const REMOVE_INSTRUCTION =
  "Remove the object under the red marking, and only that object. Fill the place where it stood with what would be behind it, " +
  "continuing the surrounding surfaces, textures, lighting and shadows naturally. Keep every other object exactly as in Image 1, " +
  "including objects next to or touching the marked area. Do not add, remove, move or redraw anything else.";
const MARKED_INSTRUCTIONS =
  "Image 1 is the original picture. Image 2 is a copy of it where the area to edit is marked with a semi-transparent red overlay and outline. " +
  "Apply the edit only inside the marked area of Image 1. Do not copy or reproduce the red marking in the result. " +
  "Keep everything outside the marked area exactly as in Image 1: same composition, framing, colors and details.";
const NOTES_INSTRUCTIONS =
  "Image 1 is the original picture. Image 2 is the same picture with the user's editing marks drawn on top: " +
  "a semi-transparent red overlay or a box marks an area to edit, an arrow points at the thing to change, a text label is the user's note about that place. " +
  "The marks are instructions only. Apply the edit to Image 1, changing only what the marks enclose or point at. " +
  "Do not draw any overlay, box, arrow or label in the result. " +
  "Keep everything else exactly as in Image 1: same composition, framing, colors and details.";
const NOTES_ONLY_INSTRUCTIONS =
  "Image 1 is the picture to edit with the user's editing marks drawn on top: " +
  "a semi-transparent red overlay or a box marks an area to edit, an arrow points at the thing to change, a text label is the user's note about that place. " +
  "The marks are instructions only, not part of the picture. Apply the edit, changing only what the marks enclose or point at. " +
  "Do not draw any overlay, box, arrow or label in the result: remove every mark and restore what is under it. " +
  "Keep everything else exactly as in Image 1: same composition, framing, colors and details.";
const WHOLE_INSTRUCTIONS =
  "Image 1 is the picture to edit. Nothing is selected: apply the edit to the whole picture. " +
  "Change only what the edit asks for and keep everything else as in Image 1.";

function labelsNote(notes: readonly Annotation[], image: number): string | null {
  const labels = notes.flatMap((n) => (n.kind === "text" ? [n.text.replace(/\s+/g, " ").trim()] : [])).filter(Boolean);
  return labels.length ? `Labels on Image ${image}: ${labels.map((l) => JSON.stringify(l)).join("; ")}.` : null;
}

function samplesNote(first: number, count: number): string {
  const which = count === 1 ? `Image ${first} is a reference sample` : `Images ${first}${count === 2 ? " and " : " to "}${first + count - 1} are reference samples`;
  return `${which} for the edit: use ${count === 1 ? "it as a visual example" : "them as visual examples"} of what to put in the area to edit. Do not edit or return ${count === 1 ? "it" : "them"}.`;
}

export type EditPromptOptions = {
  action?: EditAction;
  references?: number;
  notes?: readonly Annotation[];
  notesOnly?: boolean;
  whole?: boolean;
};

export function editModelPrompt(prompt: string, options: EditPromptOptions = {}): string {
  const references = options.references ?? 0;
  const notes = options.action === "remove" ? [] : (options.notes ?? []);
  const text = options.action === "remove" ? REMOVE_INSTRUCTION : prompt.trim() || (notes.length ? NOTES_TASK : "");
  const service = editServiceImages(options);
  const labels = labelsNote(notes, service);
  const lead = editsWhole(options)
    ? WHOLE_INSTRUCTIONS
    : !notes.length
      ? MARKED_INSTRUCTIONS
      : service === 1
        ? NOTES_ONLY_INSTRUCTIONS
        : NOTES_INSTRUCTIONS;
  const parts = [lead, ...(labels ? [labels] : []), ...(references > 0 ? [samplesNote(service + 1, references)] : [])];
  return `${parts.join(" ")}\nEdit: ${text}`;
}

export type EditReferenceLimit = { max: number; excess: number; message: string | null };

export function editReferenceLimit(
  model: Pick<PublicModel, "name" | "maxReferences">,
  count: number,
  ask: NotesOnlyAsk = {},
): EditReferenceLimit | null {
  if (editBlockerOf(model)) return null;
  const service = editServiceImages(ask);
  const max = model.maxReferences - service;
  const excess = Math.max(0, count - max);
  if (excess === 0) return { max, excess, message: null };
  const message = max === 0
    ? `${model.name} в правке не берёт референсы. Уберите их или выберите другую модель`
    : `${model.name} в правке берёт не больше ${max} референсов. Уберите лишние: ${excess}`;
  return { max, excess, message };
}

export type EditPriceInput = {
  modelId: string;
  quality?: string;
  resolution: string;
  count: number;
  prompt: string;
  action?: EditAction;
  references?: number;
  source: { width: number; height: number };
  notes?: readonly Annotation[];
  notesOnly?: boolean;
  whole?: boolean;
};

export function editLaunchOf(model: PublicModel, input: Omit<EditPriceInput, "modelId" | "count">) {
  const references = input.references ?? 0;
  const limit = editReferenceLimit(model, references, input);
  if (!limit || limit.excess > 0) return null;
  const aspect = editAspectOf(model, input.source.width, input.source.height);
  const resolution = input.resolution as Resolution;
  return {
    aspect,
    resolution,
    priceResolution: resolution,
    referenceCount: editServiceImages(input) + references,
    modelPrompt: editModelPrompt(input.prompt, {
      action: input.action,
      references,
      notes: input.notes,
      notesOnly: input.notesOnly,
      whole: input.whole,
    }),
  };
}

export function editPriceOf(input: EditPriceInput, markup: number, table: PriceTable, models?: readonly PublicModel[]): number | null {
  const model = (models ?? []).find((m) => m.id === input.modelId) ?? findModel(input.modelId);
  const launch = model && editLaunchOf(model, input);
  if (!launch) return null;
  try {
    return (
      priceOf(
        {
          model: input.modelId,
          quality: input.quality,
          resolution: launch.priceResolution,
          aspect: launch.aspect,
          referenceCount: launch.referenceCount,
        },
        markup,
        table,
      ) * input.count
    );
  } catch {
    return null;
  }
}
