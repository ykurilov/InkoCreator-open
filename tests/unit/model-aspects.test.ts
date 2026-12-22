import { describe, expect, it } from "vitest";
import { MODELS, findModel, sizeOf, validateParams } from "@shared/catalog";

// Пропорции и размеры моделей картинок ElevenLabs MCP: у каждой пропорции есть размер при каждом разрешении,
// более высокое разрешение крупнее предыдущего, а размеры соответствуют заявленной пропорции.
const STANDARD = ["1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "21:9"];
const WITH_4_1 = [...STANDARD, "1:4", "4:1"];
const WITH_8_1 = [...WITH_4_1, "1:8", "8:1"];
const BASIC = ["1:1", "3:4", "4:3", "9:16", "16:9"];
const WIDE = ["1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "1:2", "2:1", "21:9"];
const RECRAFT = ["1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "1:2", "2:1"];

const EXPECTED: Record<string, string[]> = {
  "gpt-image-2.6-sunburst": STANDARD,
  "gpt-image-2.6-flare": STANDARD,
  "gpt-image-2.5-sunburst": STANDARD,
  "gpt-image-2.5-flare": STANDARD,
  "gpt-image-2": STANDARD,
  "nano-banana-3": WITH_8_1,
  "nano-banana-2.1": WITH_8_1,
  "nano-banana-pro": STANDARD,
  "nano-banana-2": WITH_8_1,
  "seedream-5.5": BASIC,
  "seedream-5.0-pro": BASIC,
  "ideogram-4.6": RECRAFT,
  "flux-3-image": WIDE,
};

const ratioOf = (aspect: string) => {
  const [w, h] = aspect.split(":").map(Number) as [number, number];
  return w / h;
};

const NANO_BANANA_3: Record<string, string[]> = {
  "4:5": ["895×1120", "1817×2272", "3634×4544"],
  "5:4": ["1120×895", "2272×1817", "4544×3634"],
  "2:3": ["832×1248", "1664×2496", "3328×4992"],
  "21:9": ["1493×640", "3061×1312", "6122×2624"],
  "4:1": ["2048×512", "4096×1024", "8192×2048"],
  "1:8": ["352×2816", "704×5632", "1408×11264"],
};
const NANO_BANANA_21: Record<string, string[]> = {
  "4:5": ["928×1152", "1856×2304", "3712×4608"],
  "3:2": ["1264×848", "2528×1696", "5056×3392"],
  "21:9": ["1584×672", "3168×1344", "6336×2688"],
  "1:4": ["512×2064", "1024×4128", "2048×8256"],
  "8:1": ["2928×352", "5856×704", "11712×1408"],
};

const text = (modelId: string, resolution: string, aspect: string) => {
  const { width, height } = sizeOf(modelId, resolution, aspect)!;
  return `${width}×${height}`;
};

describe("пропорции каждой модели каталога MCP", () => {
  it.each(Object.entries(EXPECTED))("%s", (modelId, aspects) => {
    expect(findModel(modelId)!.aspects).toEqual(aspects);
  });

  it("у каждой пропорции есть размер при каждом разрешении модели", () => {
    for (const model of MODELS) {
      for (const resolution of model.resolutions) {
        for (const aspect of model.aspects) expect(sizeOf(model.id, resolution, aspect), `${model.id} ${resolution} ${aspect}`).not.toBeNull();
      }
    }
  });

  it("размер совпадает с пропорцией с точностью 1,5 % (готовые списки Nano Banana — до 4 %)", () => {
    const listed = new Set(["nano-banana-2.1", "nano-banana-pro", "nano-banana-2", "nano-banana-2-lite", "nano-banana"]);
    for (const model of MODELS) {
      for (const resolution of model.resolutions) {
        for (const aspect of model.aspects) {
          const { width, height } = sizeOf(model.id, resolution, aspect)!;
          expect(Math.abs(width / height / ratioOf(aspect) - 1), `${model.id} ${resolution} ${aspect} ${width}×${height}`).toBeLessThan(listed.has(model.id) ? 0.04 : 0.015);
        }
      }
    }
  });

  it("одно разрешение крупнее другого при той же пропорции", () => {
    for (const model of MODELS) {
      for (const aspect of model.aspects) {
        const areas = model.resolutions.map((resolution) => {
          const { width, height } = sizeOf(model.id, resolution, aspect)!;
          return width * height;
        });
        for (let i = 1; i < areas.length; i++) expect(areas[i]!, `${model.id} ${aspect}`).toBeGreaterThan(areas[i - 1]!);
      }
    }
  });

  it.each([
    ["nano-banana-3", NANO_BANANA_3, ["1K", "2K", "4K"]],
    ["nano-banana-2.1", NANO_BANANA_21, ["1K", "2K", "4K"]],
  ] as const)("%s: табличные размеры", (modelId, table, resolutions) => {
    for (const [aspect, sizes] of Object.entries(table)) {
      resolutions.forEach((resolution, i) => expect(text(modelId, resolution, aspect), `${resolution} ${aspect}`).toBe(sizes[i]));
    }
  });

  it("Nano Banana Pro — размеры Nano Banana 2.1 там, где пропорция у неё есть", () => {
    for (const aspect of findModel("nano-banana-pro")!.aspects) {
      for (const resolution of ["1K", "2K", "4K"]) expect(text("nano-banana-pro", resolution, aspect)).toBe(text("nano-banana-2.1", resolution, aspect));
    }
  });

  it("validateParams: поддерживаемая пропорция модели проходит, чужая — нет", () => {
    const base = { quality: undefined, count: 1, referenceCount: 0 } as const;
    expect(validateParams({ ...base, modelId: "nano-banana-3", resolution: "2K", aspect: "4:5" })).toEqual([]);
    expect(validateParams({ ...base, modelId: "nano-banana-3", resolution: "4K", aspect: "8:1" })).toEqual([]);
    expect(validateParams({ ...base, modelId: "flux-3-image", resolution: "2K", aspect: "2:1" })).toEqual([]);
    expect(validateParams({ ...base, modelId: "nano-banana-pro", resolution: "1K", aspect: "4:1" })[0]?.path).toBe("aspect");
    expect(validateParams({ ...base, modelId: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "4:1" })[0]?.path).toBe("aspect");
    expect(validateParams({ ...base, modelId: "seedream-5.5", resolution: "1K", aspect: "21:9" })[0]?.path).toBe("aspect");
  });

  it("sizeOf бросает ошибку на пропорцию, которой у модели нет", () => {
    expect(() => sizeOf("gpt-image-2.5-flare", "1K", "8:1")).toThrow();
    expect(() => sizeOf("ideogram-4.6", "2K", "21:9")).toThrow();
  });
});
