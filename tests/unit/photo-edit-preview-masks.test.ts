import { describe, expect, it } from "vitest";
import { compileRecipe } from "@shared/photo-edit/compile";
import { maskPlanes, maskWeightsOf, prepareMasks } from "@shared/photo-edit/masks";
import { renderImage } from "@shared/photo-edit/pixel";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import { normalizeRecipe, type Mask } from "@shared/photo-edit/recipe";
import { jobRunner, type JobReply, type JobRequest } from "@/features/viewer/editor/gl/preview-jobs";

// Выделения в живой картинке (specs/018-image-lightroom, этап 5): воркер считает веса для видеокарты (по четыре
// выделения в RGBA) и кадр запасного пути — теми же функциями, что и сервер.

function picture(width: number, height: number): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) data.set([(i * 7) % 256, (i * 13) % 256, (i * 3) % 256, 255], i * 4);
  return { data, width, height, channels: 4 };
}

const subject: AreaMaskImage = (() => {
  const data = new Uint8Array(16 * 8);
  for (let i = 0; i < data.length; i += 1) data[i] = i % 16 < 8 ? 0 : 255;
  return { data, width: 16, height: 8 };
})();

const radial = (id: string, x: number): Mask => ({
  id,
  local: { exposure: 100 },
  parts: [{ op: "add", kind: "radial", center: { x, y: 0.5 }, rx: 0.2, ry: 0.2, angle: 0, feather: 50, inside: true }],
});
const ai: Mask = { id: "ai", local: { saturation: -100 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId: "m1" }] };

/** Исполнитель заданий без воркера: ответы — в список. */
function runner() {
  const replies: JobReply[] = [];
  const run = jobRunner((message) => replies.push(message));
  return { run: (request: JobRequest) => run(request), replies };
}

describe("веса выделений для видеокарты", () => {
  const source = picture(60, 40);
  const masks = [radial("a", 0.2), radial("b", 0.4), radial("c", 0.6), radial("d", 0.8), ai];

  it("по четыре выделения в RGBA, порядок — как в рецепте; числа — как у эталона", () => {
    const { run, replies } = runner();
    run({ type: "layers", source, scale: 1 });
    run({ type: "areas", areas: { m1: subject } });
    run({ type: "masks", id: 1, masks });
    const reply = replies.find((r) => r.type === "masks");
    expect(reply).toMatchObject({ type: "masks", id: 1, ids: ["a", "b", "c", "d", "ai"] });
    if (reply?.type !== "masks") return;
    expect(reply.textures).toHaveLength(2);
    const reference = maskPlanes(prepareMasks(masks, source, { m1: subject }), source);
    const n = source.width * source.height;
    for (let i = 0; i < n; i += 97)
      for (let k = 0; k < masks.length; k += 1) expect(reply.textures[k >> 2]![i * 4 + (k & 3)]).toBe(reference[i * masks.length + k]);
    // Пустые места второй текстуры — нули.
    expect(reply.textures[1]![(n >> 1) * 4 + 1]).toBe(0);
  });

  it("файл маски нейросети пришёл позже — то же выделение считается заново", () => {
    const { run, replies } = runner();
    run({ type: "layers", source, scale: 1 });
    run({ type: "masks", id: 1, masks: [ai] });
    run({ type: "areas", areas: { m1: subject } });
    run({ type: "masks", id: 2, masks: [ai] });
    const [first, second] = replies.filter((r) => r.type === "masks");
    const at = (r: JobReply | undefined, x: number) => (r?.type === "masks" ? r.textures[0]![(20 * source.width + x) * 4] : NaN);
    expect(at(first, 55)).toBe(0);
    expect(at(second, 55)).toBeGreaterThan(0.9);
  });

  it("без выделений — ни одной текстуры", () => {
    const { run, replies } = runner();
    run({ type: "layers", source, scale: 1 });
    run({ type: "masks", id: 1, masks: [] });
    expect(replies.find((r) => r.type === "masks")).toMatchObject({ ids: [], textures: [] });
  });
});

describe("запасной путь без видеокарты", () => {
  it("кадр с выделениями — как у эталона с теми же весами", () => {
    const source = picture(60, 40);
    const recipe = normalizeRecipe({ v: 2, global: { contrast: 20 }, masks: [radial("a", 0.3), ai] });
    const frame = { left: 5, top: 4, width: 50, height: 30 };
    const { run, replies } = runner();
    run({ type: "source", source, scale: 1 });
    run({ type: "areas", areas: { m1: subject } });
    const edit = compileRecipe(recipe);
    run({ type: "render", id: 7, edit, masks: recipe.masks!, frame });
    const reply = replies.find((r) => r.type === "frame");
    expect(reply?.type).toBe("frame");
    if (reply?.type !== "frame") return;
    const maskWeights = maskWeightsOf(prepareMasks(recipe.masks!, source, { m1: subject }), source, frame);
    const reference = renderImage(source, edit, { frame, maskWeights });
    expect(Array.from(reply.pixels.data)).toEqual(Array.from(reference.data));
    const plain = renderImage(source, edit, { frame });
    expect(Array.from(reply.pixels.data)).not.toEqual(Array.from(plain.data));
  });
});
