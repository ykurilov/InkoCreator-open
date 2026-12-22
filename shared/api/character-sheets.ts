import { z } from "zod";
import { referenceSchema } from "./references.ts";

export { CHARACTER_SHEET_LABEL, CHARACTER_SHEET_MODEL_ID, isCharacterSheet } from "../character-sheet-label.ts";
export const MAX_SHEET_FACES = 4;

const sheetNameSchema = z.string().trim().min(1).max(60).describe("чья карта: имя человека или персонажа");
const frameShift = (direction: string) => z.number().min(-0.5).max(0.5).optional().describe(direction);

const faceFramingSchema = z.object({
  cell: z.number().int().min(1).max(4).describe("ячейка лица — номер фото среди faceReferenceIds, с 1"),
  zoom: z.number().min(0.6).max(1.6).optional().describe("размер кадра: меньше 1 — лицо крупнее, больше 1 — мельче и видно больше вокруг. Без него 1"),
  shiftX: frameShift("сдвиг кадра по ширине, доля ширины кадра: плюс — вправо, минус — влево"),
  shiftY: frameShift("сдвиг кадра по высоте, доля высоты кадра: плюс — вниз, минус — вверх, больше места над головой"),
});

const bodyFramingSchema = z.object({
  width: z.number().min(0.6).max(1.6).optional().describe("ширина кадра человека: больше 1 — шире, меньше 1 — уже. Без него 1"),
  shiftX: frameShift("сдвиг кадра по ширине, доля ширины кадра: плюс — вправо, минус — влево"),
  shiftY: frameShift("сдвиг верха кадра, доля высоты фото: минус — больше места над головой, плюс — меньше"),
});

export const buildCharacterSheetInputSchema = z.object({
  faceReferenceIds: z.array(z.string().uuid()).min(1).max(MAX_SHEET_FACES).describe("id фото лиц из загрузок пользователя"),
  bodyReferenceId: z.string().uuid().describe("id фото тела из загрузок пользователя"),
  name: sheetNameSchema,
  faceFraming: z.array(faceFramingSchema).max(4).optional().describe("поправки кадров лиц, только для ячеек с огрехом. Без них кадр по найденному лицу: от волос до шеи, лица в одном масштабе"),
  bodyFraming: bodyFramingSchema.optional().describe("поправка кадра фото тела. Без неё кадр плотно по человеку от волос до низа фото"),
});
export type BuildCharacterSheetInput = z.infer<typeof buildCharacterSheetInputSchema>;

export const createCharacterSheetRequestSchema = buildCharacterSheetInputSchema
  .pick({ faceReferenceIds: true, bodyReferenceId: true, name: true })
  .extend({ clientId: z.string().uuid().optional() });
export type CreateCharacterSheetRequest = z.infer<typeof createCharacterSheetRequestSchema>;

export const createCharacterSheetResponseSchema = z.object({ reference: referenceSchema, resultId: z.uuid(), bodyFaceFound: z.boolean() });
export type CreateCharacterSheetResponse = z.infer<typeof createCharacterSheetResponseSchema>;

export const markCharacterSheetInputSchema = z.object({
  referenceId: z.string().uuid().describe("id готового листа из «Моих загрузок» или панели промпта, либо referenceId карты, которую надо переименовать"),
  name: sheetNameSchema,
});

export type CharacterSheetPhotos = { faceReferenceIds: string[]; bodyReferenceId: string };
export type CharacterSheetView = {
  referenceId: string;
  name: string | null;
  resultId: string | null;
  photos: CharacterSheetPhotos | null;
  width: number;
  height: number;
  createdAt: string;
};

export type BuildCharacterSheetOutput =
  | { status: "ok"; referenceId: string; resultId: string; width: number; height: number; faceFound: boolean[] }
  | { status: "error"; code: "not_found" | "not_image"; message: string }
  | { status: "error"; code: "no_face"; message: string; referenceIds: string[] };

export type FindCharacterSheetsOutput = { status: "ok"; sheets: CharacterSheetView[] };
export type MarkCharacterSheetOutput = { status: "ok"; referenceId: string; name: string } | { status: "error"; code: "not_found" | "not_image"; message: string };
export type CharacterSheetChangeOutput = { status: "ok"; referenceId: string; resultId: string | null } | { status: "error"; code: "not_found"; message: string };
