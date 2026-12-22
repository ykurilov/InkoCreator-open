import { describe, expect, it } from "vitest";
import { findModel, imagePriceTable, type PublicModel } from "@shared/catalog";
import { editAspectOf, editModelPrompt, editPriceOf, editBlockerOf, editReferenceLimit } from "@shared/brush-edit";
import { priceOf } from "@shared/pricing";

// «Править кистью» (specs/015-brush-edit): кто правит, пропорции от оригинала, цена и приписка к запросу.

const PRICE_TABLE = imagePriceTable();
const model = (id: string): PublicModel => findModel(id)!;

describe("кто правит кистью", () => {
  it("все модели с двумя референсами, GPT Image 2.x тоже — по копии с пометкой", () => {
    for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.5-flare", "seedream-5.5", "nano-banana-3", "nano-banana-2.1", "ideogram-4.6", "flux-3-image"]) {
      expect(editBlockerOf(model(id))).toBeNull();
    }
  });

  it("одного референса мало и у GPT: оригинал и копия с пометкой — две картинки", () => {
    expect(editBlockerOf({ ...model("seedream-5.5"), maxReferences: 0 })).toMatch(/не умеет/);
    expect(editBlockerOf({ ...model("gpt-image-2.6-sunburst"), maxReferences: 1 })).toMatch(/не умеет/);
  });
});

describe("пропорции от оригинала", () => {
  const gpt = model("gpt-image-2.6-sunburst");
  it("ближайшие из доступных модели", () => {
    expect(editAspectOf(gpt, 1024, 1024)).toBe("1:1");
    expect(editAspectOf(gpt, 1254, 1254)).toBe("1:1");
    expect(editAspectOf(gpt, 1024, 768)).toBe("4:3");
    expect(editAspectOf(gpt, 768, 1024)).toBe("3:4");
    expect(editAspectOf(gpt, 1000, 1700)).toBe("9:16");
    expect(editAspectOf(gpt, 3000, 1600)).toBe("16:9");
  });
});

describe("запрос модели", () => {
  it("копия с пометкой — английская приписка: картинка 1, картинка 2, только помеченное, без пометки", () => {
    const prompt = editModelPrompt("добавь красную шляпу");
    expect(prompt).toContain("добавь красную шляпу");
    expect(prompt).toMatch(/Image 1/);
    expect(prompt).toMatch(/Image 2/);
    expect(prompt).toMatch(/only/i);
    expect(prompt).toMatch(/do not (copy|reproduce|include)/i);
  });
});

describe("цена", () => {
  it("как у обычной генерации: число референсов способа, длина запроса модели, × варианты", () => {
    const settings = { modelId: "seedream-5.5", resolution: "1K", count: 2 };
    const source = { width: 1024, height: 768 };
    const price = editPriceOf({ ...settings, prompt: "добавь шляпу", source }, 1.5, PRICE_TABLE);
    const perImage = priceOf(
      {
        model: "seedream-5.5",
        resolution: "1K",
        aspect: "4:3",
        referenceCount: 2,
      },
      1.5,
      PRICE_TABLE,
    );
    expect(price).toBe(perImage * 2);
  });

  it("GPT — две картинки и приписка к пометке, как у остальных", () => {
    const input = { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 1, prompt: "hat", source: { width: 1024, height: 1024 } };
    const expected = priceOf({ model: input.modelId, quality: "medium", resolution: "1K", aspect: "1:1", referenceCount: 2 }, 1, PRICE_TABLE);
    expect(editPriceOf(input, 1, PRICE_TABLE)).toBe(expected);
  });

  it("недоступная модель — null", () => {
    expect(editPriceOf({ modelId: "нет такой", resolution: "1K", count: 1, prompt: "x", source: { width: 10, height: 10 } }, 1, PRICE_TABLE)).toBeNull();
  });
});

describe("референсы в окне кисти", () => {
  it("лимит модели — за вычетом картинок, которые приложение уже шлёт", () => {
    // Оригинал и копия (2): GPT и Seedream — из 10 остаётся 8; Nano Banana 2.1 — из 14 остаётся 12.
    expect(editReferenceLimit(model("gpt-image-2.6-sunburst"), 0)).toMatchObject({ max: 8, excess: 0, message: null });
    expect(editReferenceLimit(model("seedream-5.5"), 8)).toMatchObject({ max: 8, excess: 0, message: null });
    expect(editReferenceLimit(model("nano-banana-2.1"), 0)).toMatchObject({ max: 12 });
  });

  it("лишние — сколько и понятная подсказка с лимитом", () => {
    const limit = editReferenceLimit(model("seedream-5.5"), 10)!;
    expect(limit.excess).toBe(2);
    expect(limit.message).toMatch(/8/);
    expect(limit.message).toMatch(/Уберите/);
  });

  it("модель, которая не правит, — null", () => {
    expect(editReferenceLimit({ ...model("seedream-5.5"), maxReferences: 1 }, 0)).toBeNull();
  });

  it("запрос: картинки после служебных — образцы для правки, с третьей", () => {
    expect(editModelPrompt("put this hat", { references: 2 })).toMatch(/Images 3 and 4/);
    const marked = editModelPrompt("put this hat", { references: 1 });
    expect(marked).toMatch(/Image 3 is/);
    expect(marked).toMatch(/sample/i);
    expect(marked).toContain("put this hat");
  });

  it("без референсов запрос прежний", () => {
    expect(editModelPrompt("hat", { references: 0 })).toBe(editModelPrompt("hat"));
  });

  it("цена — с референсами, как у обычной генерации", () => {
    const input = { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 1, prompt: "hat", references: 2, source: { width: 1024, height: 1024 } };
    const expected = priceOf({ model: input.modelId, quality: "medium", resolution: "1K", aspect: "1:1", referenceCount: 4 }, 1, PRICE_TABLE);
    expect(editPriceOf(input, 1, PRICE_TABLE)).toBe(expected);
  });

  it("референсов больше лимита — цены нет", () => {
    const input = { modelId: "seedream-5.5", resolution: "1K", count: 1, prompt: "hat", references: 9, source: { width: 1024, height: 1024 } };
    expect(editPriceOf(input, 1, PRICE_TABLE)).toBeNull();
  });
});

describe("«Убрать»", () => {
  it("английская инструкция: убрать только помеченный предмет, соседей не трогать", () => {
    const prompt = editModelPrompt("что угодно", { action: "remove" });
    expect(prompt).toMatch(/Image 2/);
    expect(prompt).toMatch(/Remove the object under the red marking, and only that object/);
    expect(prompt).toMatch(/Keep every other object/);
    expect(prompt).not.toContain("что угодно");
  });

  it("цена — за две картинки", () => {
    const input = { modelId: "seedream-5.5", resolution: "1K", count: 1, prompt: "", action: "remove" as const, source: { width: 1024, height: 768 } };
    const expected = priceOf({ model: "seedream-5.5", resolution: "1K", aspect: "4:3", referenceCount: 2 }, 1, PRICE_TABLE);
    expect(editPriceOf(input, 1, PRICE_TABLE)).toBe(expected);
  });

  it("цена «Убрать» у GPT — за две картинки", () => {
    const input = { modelId: "gpt-image-2.6-sunburst", quality: "low", resolution: "1K", count: 1, prompt: "", action: "remove" as const, source: { width: 1024, height: 768 } };
    const expected = priceOf({ model: "gpt-image-2.6-sunburst", quality: "low", resolution: "1K", aspect: "4:3", referenceCount: 2 }, 1, PRICE_TABLE);
    expect(editPriceOf(input, 1, PRICE_TABLE)).toBe(expected);
  });
});
