import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { editInputsOf } from "@server/brush-edit/files";
import { brushPlan } from "@/features/viewer/brush-zones";
import { editModelPrompt, editPriceOf, editReferenceLimit, editServiceImages } from "@shared/brush-edit";
import { findModel, imagePriceTable, type PublicModel } from "@shared/catalog";
import type { Annotation } from "@shared/photo-edit/annotations";
import { priceOf } from "@shared/pricing";

const PRICE_TABLE = imagePriceTable();

// «Править кистью» без выделения: ничего не закрашено и не помечено — нейросеть правит всю картинку по тексту.
// Модели уходит один оригинал, без копии с пометкой: помечать нечего.

const model = (id: string): PublicModel => findModel(id)!;
const arrow: Annotation = { id: "a", kind: "arrow", from: { x: 0.1, y: 0.2 }, to: { x: 0.4, y: 0.2 }, color: "blue", width: 0.02 };

describe("запрос модели без выделения", () => {
  it("одна картинка — сама картинка, правится целиком; ни пометки, ни второй картинки", () => {
    const prompt = editModelPrompt("сделай ночь", { whole: true });
    expect(prompt).toMatch(/Image 1/);
    expect(prompt).not.toMatch(/Image 2/);
    expect(prompt).not.toMatch(/red|mark/i);
    expect(prompt).toMatch(/whole/i);
    expect(prompt.endsWith("Edit: сделай ночь")).toBe(true);
  });

  it("референсы человека — со второй картинки", () => {
    expect(editModelPrompt("сделай ночь", { whole: true, references: 1 })).toMatch(/Image 2 is a reference sample/);
  });

  it("пометки главнее: со стрелкой — копия с пометками, как раньше", () => {
    expect(editModelPrompt("шляпу", { whole: true, notes: [arrow] })).toBe(editModelPrompt("шляпу", { notes: [arrow] }));
  });

  it("«Убрать» без выделения не бывает: флаг не меняет инструкцию на удаление", () => {
    expect(editModelPrompt("", { action: "remove", whole: true })).toBe(editModelPrompt("", { action: "remove" }));
  });
});

describe("картинки и референсы без выделения", () => {
  it("служебная картинка одна — оригинал; у GPT референсов человека на одну больше", () => {
    expect(editServiceImages({ whole: true })).toBe(1);
    expect(editServiceImages({ whole: true, notes: [arrow] })).toBe(2);
    expect(editServiceImages({ whole: true, action: "remove" })).toBe(2);
    expect(editReferenceLimit(model("gpt-image-2.6-sunburst"), 0, { whole: true })).toMatchObject({ max: 9 });
  });

  it("цена — за одну картинку и свой запрос", () => {
    const input = { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 2, prompt: "сделай ночь", whole: true, source: { width: 1024, height: 768 } };
    const perImage = priceOf({ model: input.modelId, quality: "medium", resolution: "1K", aspect: "4:3", referenceCount: 1 }, 1.5, PRICE_TABLE);
    expect(editPriceOf(input, 1.5, PRICE_TABLE)).toBe(perImage * 2);
  });
});

describe("кнопки без выделения", () => {
  it("ничего не выделено, текст есть — «Изменить» доступно и главное, окно закрывается после запуска", () => {
    const plan = brushPlan({ painted: false, erased: false, hasPrompt: true });
    expect(plan.editEnabled).toBe(true);
    expect(plan.removeEnabled).toBe(false);
    expect(plan.main).toBe("edit");
    expect(plan.closesAfter("edit")).toBe(true);
  });

  it("ничего нет — подсказка говорит, что по одному тексту изменится вся картинка", () => {
    const plan = brushPlan({ painted: false, erased: false, hasPrompt: false });
    expect(plan.editEnabled).toBe(false);
    expect(plan.hint).toMatch(/вся картинка/);
  });

  it("только стёртое и текст — «Изменить» выключено, подсказка объясняет почему", () => {
    const plan = brushPlan({ painted: false, erased: true, hasPrompt: true });
    expect(plan.editEnabled).toBe(false);
    expect(plan.main).toBe("remove");
    expect(plan.hint).toMatch(/«Убрать».*текст/);
  });
});

describe("картинки для модели без выделения", () => {
  it("одна — оригинал без заливки", async () => {
    const grey = await sharp({ create: { width: 200, height: 120, channels: 3, background: "#808080" } }).png().toBuffer();
    const full = await sharp(Buffer.alloc(200 * 120, 255), { raw: { width: 200, height: 120, channels: 1 } }).png().toBuffer();
    const { references } = await editInputsOf(grey, full, undefined, { whole: true });
    expect(references).toHaveLength(1);
    const { data } = await sharp(Buffer.from(references[0]!.split(",")[1]!, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const centre = (60 * 200 + 100) * 3;
    expect(Math.abs(data[centre]! - data[centre + 2]!)).toBeLessThan(10);
  });
});
