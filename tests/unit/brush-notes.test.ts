import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { editAreaOf, editInputsOf } from "@server/brush-edit/files";
import { brushPlan } from "@/features/viewer/brush-zones";
import { editLaunchOf, editModelPrompt, editPriceOf, editReferenceLimit, NOTES_LABEL } from "@shared/brush-edit";
import { findModel, imagePriceTable } from "@shared/catalog";
import { editRequestSchema } from "@shared/api/brush-edit";
import type { Annotation } from "@shared/photo-edit/annotations";

const PRICE_TABLE = imagePriceTable();

// Пометки в «Править кистью» (specs/022-brush-notes): запрос модели, цена, план кнопок, область правки и копия
// с пометками для модели.

const W = 200;
const H = 120;
const arrow: Annotation = { id: "a", kind: "arrow", from: { x: 0.1, y: 0.2 }, to: { x: 0.4, y: 0.2 }, color: "blue", width: 0.02 };
const box: Annotation = { id: "b", kind: "rect", from: { x: 0.5, y: 0.25 }, to: { x: 0.75, y: 0.75 }, color: "yellow", width: 0.01 };
const label: Annotation = { id: "c", kind: "text", at: { x: 0.1, y: 0.7 }, text: "сюда шляпу\nкрасную", color: "red", size: 0.05 };

describe("запрос модели с пометками", () => {
  it("без пометок — ровно как раньше", () => {
    expect(editModelPrompt("добавь шляпу", { notes: [] })).toBe(editModelPrompt("добавь шляпу"));
  });

  it("с пометками: что значат заливка, рамка, стрелка и подпись; не переносить их в результат; текст человека — в конце", () => {
    const prompt = editModelPrompt("добавь шляпу", { notes: [arrow, box] });
    expect(prompt).not.toBe(editModelPrompt("добавь шляпу"));
    expect(prompt).toMatch(/Image 1/);
    expect(prompt).toMatch(/Image 2/);
    expect(prompt).toMatch(/arrow/i);
    expect(prompt).toMatch(/box/i);
    expect(prompt).toMatch(/do not (draw|reproduce)/i);
    expect(prompt.endsWith("Edit: добавь шляпу")).toBe(true);
  });

  it("подписи повторяются дословно, перевод строки — пробел", () => {
    const prompt = editModelPrompt("добавь шляпу", { notes: [label] });
    expect(prompt).toContain('"сюда шляпу красную"');
  });

  it("у «Убрать» пометок нет: запрос как у обычного «Убрать»", () => {
    expect(editModelPrompt("", { action: "remove", notes: [arrow] })).toBe(editModelPrompt("", { action: "remove" }));
  });

  it("референсы человека — после двух служебных картинок и с пометками", () => {
    expect(editModelPrompt("шляпа", { notes: [arrow], references: 1 })).toMatch(/Image 3 is a reference sample/);
  });
});

describe("правка по одним пометкам и «Только картинка с пометками»", () => {
  it("пустой текст и пометки — просьба сделать, что показано пометками; подписи дословно; без пометок пусто не бывает", () => {
    const prompt = editModelPrompt("  ", { notes: [arrow, label] });
    expect(prompt).toMatch(/\nEdit: \S/);
    expect(prompt.split("\nEdit: ")[1]).toMatch(/marks/i);
    expect(prompt).toContain('"сюда шляпу красную"');
    // Текст человека есть — он и уходит.
    expect(editModelPrompt("шляпа", { notes: [arrow] }).endsWith("Edit: шляпа")).toBe(true);
  });

  it("одна картинка: приписка не называет оригинал и вторую картинку, пометки не рисовать; подписи — на Image 1", () => {
    const prompt = editModelPrompt("шляпа", { notes: [arrow, label], notesOnly: true });
    expect(prompt).not.toBe(editModelPrompt("шляпа", { notes: [arrow, label] }));
    expect(prompt).toMatch(/Image 1/);
    expect(prompt).not.toMatch(/Image 2/);
    expect(prompt).toMatch(/do not (draw|reproduce)|remove every/i);
    expect(prompt).toContain('Labels on Image 1: "сюда шляпу красную"');
    expect(prompt.endsWith("Edit: шляпа")).toBe(true);
    // Референсы человека — со второй картинки.
    expect(editModelPrompt("шляпа", { notes: [arrow], notesOnly: true, references: 2 })).toMatch(/Images 2 and 3 are reference samples/);
  });

  it("галочка без пометок и у «Убрать» не действует", () => {
    expect(editModelPrompt("шляпа", { notesOnly: true })).toBe(editModelPrompt("шляпа"));
    expect(editModelPrompt("", { action: "remove", notes: [arrow], notesOnly: true })).toBe(editModelPrompt("", { action: "remove" }));
  });

  it("одна служебная картинка: в запуск — на картинку меньше, референсов модель берёт на один больше", () => {
    const model = findModel("seedream-5.5")!;
    const input = { resolution: "1K", prompt: "шляпа", source: { width: W, height: H }, notes: [arrow] };
    expect(editLaunchOf(model, input)!.referenceCount).toBe(2);
    expect(editLaunchOf(model, { ...input, notesOnly: true })!.referenceCount).toBe(1);
    expect(editLaunchOf(model, { ...input, notesOnly: true, notes: [] })!.referenceCount).toBe(2);
    const two = editReferenceLimit(model, 0)!;
    expect(editReferenceLimit(model, 0, { notes: [arrow], notesOnly: true })!.max).toBe(two.max + 1);
    expect(editReferenceLimit(model, 0, { notesOnly: true })!.max).toBe(two.max);
    expect(editLaunchOf(model, { ...input, notesOnly: true, references: two.max + 1 })).not.toBeNull();
    expect(editLaunchOf(model, { ...input, references: two.max + 1 })).toBeNull();
  });

  it("цена — та же функция: от галочки и пустого текста считается по тому, что уйдёт модели", () => {
    const base = { modelId: "seedream-5.5", resolution: "1K", count: 2, prompt: "", source: { width: W, height: H }, notes: [arrow] };
    for (const notesOnly of [false, true]) {
      const model = findModel("seedream-5.5")!;
      const launch = editLaunchOf(model, { ...base, notesOnly })!;
      expect(launch.modelPrompt).toBe(editModelPrompt("", { notes: [arrow], notesOnly }));
      expect(editPriceOf({ ...base, notesOnly }, 1.5, PRICE_TABLE)).toBeGreaterThan(0);
    }
  });

  it("подпись для ленты — по-русски", () => {
    expect(NOTES_LABEL).toMatch(/пометк/);
  });
});

describe("цена с пометками", () => {
  it("та же функция: длинные подписи удлиняют запрос модели — цена не меньше, чем без них", () => {
    const base = { modelId: "seedream-5.5", resolution: "1K", count: 1, prompt: "шляпа", source: { width: W, height: H } };
    const plain = editPriceOf(base, 1.5, PRICE_TABLE)!;
    const long: Annotation = { ...label, text: "очень длинная подпись ".repeat(9).trim() };
    const noted = editPriceOf({ ...base, notes: [long, { ...long, id: "d" }, { ...long, id: "e" }] }, 1.5, PRICE_TABLE)!;
    expect(plain).toBeGreaterThan(0);
    expect(noted).toBeGreaterThanOrEqual(plain);
  });
});

describe("кнопки с пометками", () => {
  it("есть пометки — «Изменить» доступно и без текста: нейросеть сделает, что показано пометками", () => {
    for (const painted of [false, true]) {
      const blank = brushPlan({ painted, erased: false, noted: true, hasPrompt: false });
      expect(blank.editEnabled).toBe(true);
      expect(blank.main).toBe("edit");
      expect(blank.hint).toMatch(/пометками/);
    }
    // Закрашено без пометок — текст обязателен, как раньше.
    const painted = brushPlan({ painted: true, erased: false, noted: false, hasPrompt: false });
    expect(painted.editEnabled).toBe(false);
    expect(painted.hint).toMatch(/Напишите, что сделать/);
    // Пометки и стёртое без текста: обе кнопки, подсказка не требует текста.
    const both = brushPlan({ painted: false, erased: true, noted: true, hasPrompt: false });
    expect(both.editEnabled && both.removeEnabled).toBe(true);
    expect(both.hint).not.toMatch(/напишите/i);
  });

  it("рамка или стрелка без закрашенного — «Изменить» с текстом доступно", () => {
    const written = brushPlan({ painted: false, erased: false, noted: true, hasPrompt: true });
    expect(written.editEnabled).toBe(true);
    expect(written.main).toBe("edit");
    expect(written.closesAfter("edit")).toBe(true);
  });

  it("пометки и стёртое: после «Убрать» окно остаётся — пометки ещё не отправлены", () => {
    const plan = brushPlan({ painted: false, erased: true, noted: true, hasPrompt: true });
    expect(plan.closesAfter("remove")).toBe(false);
    expect(plan.closesAfter("edit")).toBe(false);
  });

  it("ничего нет — подсказка называет кисть, рамку, стрелку и ластик", () => {
    const plan = brushPlan({ painted: false, erased: false, hasPrompt: false });
    expect(plan.hint).toMatch(/кистью/);
    expect(plan.hint).toMatch(/рамкой/);
    expect(plan.hint).toMatch(/стрелкой/);
    expect(plan.hint).toMatch(/ластиком/);
  });
});

describe("запрос POST /api/edits", () => {
  const body = {
    clientId: crypto.randomUUID(),
    sourceResultId: crypto.randomUUID(),
    prompt: "шляпа",
    modelId: "seedream-5.5",
    resolution: "1K",
    count: 1,
    keepRest: true,
    mask: "data:image/png;base64,AAAA",
    expectedPrice: 10,
  };
  it("пустой текст — только с пометками; notesOnly необязательно и без значения по умолчанию (ключ повтора старых тел тот же)", () => {
    expect(editRequestSchema.safeParse({ ...body, prompt: "" }).success).toBe(false);
    expect(editRequestSchema.safeParse({ ...body, prompt: "", annotations: [] }).success).toBe(false);
    expect(editRequestSchema.safeParse({ ...body, prompt: "", annotations: [arrow] }).success).toBe(true);
    expect(editRequestSchema.parse(body)).not.toHaveProperty("notesOnly");
    expect(editRequestSchema.parse({ ...body, annotations: [arrow], notesOnly: true }).notesOnly).toBe(true);
  });

  it("пометки необязательны; не больше 30", () => {
    expect(editRequestSchema.parse(body).annotations).toBeUndefined();
    expect(editRequestSchema.parse({ ...body, annotations: [arrow] }).annotations).toHaveLength(1);
    expect(editRequestSchema.safeParse({ ...body, annotations: Array.from({ length: 31 }, () => arrow) }).success).toBe(false);
  });
});

async function maskPng(rect: { x0: number; y0: number; x1: number; y1: number } | null) {
  const data = new Uint8Array(W * H);
  if (rect) for (let y = rect.y0; y < rect.y1; y++) for (let x = rect.x0; x < rect.x1; x++) data[y * W + x] = 255;
  return sharp(Buffer.from(data), { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
}
const bitsOf = async (png: Buffer) => sharp(png).greyscale().raw().toBuffer();

describe("область правки", () => {
  it("закрашенное и внутренность рамок", async () => {
    const area = (await editAreaOf(await maskPng({ x0: 10, y0: 10, x1: 30, y1: 30 }), W, H, [box, arrow]))!;
    const bits = await bitsOf(area);
    expect(bits[20 * W + 20]).toBe(255);
    // Середина рамки (0.5..0.75 × 0.25..0.75).
    expect(bits[60 * W + 125]).toBe(255);
    // Стрелка область не добавляет, если есть закрашенное или рамка.
    expect(bits[24 * W + 50]).toBe(0);
    expect(bits[110 * W + 190]).toBe(0);
  });

  it("только рамка — область из неё, закрашивать не нужно", async () => {
    const bits = await bitsOf((await editAreaOf(await maskPng(null), W, H, [box]))!);
    expect(bits[60 * W + 125]).toBe(255);
    expect(bits[5 * W + 5]).toBe(0);
  });

  it("только стрелки и подписи — вся картинка", async () => {
    const bits = await bitsOf((await editAreaOf(await maskPng(null), W, H, [arrow, label]))!);
    expect(bits.every((v) => v === 255)).toBe(true);
  });

  it("ничего — null (422 «Закрасьте»)", async () => {
    expect(await editAreaOf(await maskPng(null), W, H, undefined)).toBeNull();
    expect(await editAreaOf(await maskPng(null), W, H, [])).toBeNull();
  });
});

/** Серый 128 после сжатия WebP — в пределах пары единиц. */
const grayish = (rgb: number[]) => rgb.every((v) => Math.abs(v - 128) <= 3);

describe("копия для модели с пометками", () => {
  const grey = () => sharp({ create: { width: W, height: H, channels: 3, background: "#808080" } }).png().toBuffer();
  const pixelsOf = async (uri: string) => {
    const { data, info } = await sharp(Buffer.from(uri.split(",")[1]!, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return (fx: number, fy: number) => {
      const i = (Math.round(fy * (info.height - 1)) * info.width + Math.round(fx * (info.width - 1))) * 3;
      return [data[i]!, data[i + 1]!, data[i + 2]!];
    };
  };

  it("оригинал чистый; на копии — пометки их цветом поверх заливки области", async () => {
    const area = (await editAreaOf(await maskPng(null), W, H, [box, arrow]))!;
    const { references } = await editInputsOf(await grey(), area, [box, arrow]);
    expect(references).toHaveLength(2);
    const original = await pixelsOf(references[0]!);
    const marked = await pixelsOf(references[1]!);
    // Середина стрелки — синяя на копии, серая на оригинале.
    const [r, g, b] = marked(0.25, 0.2);
    expect(b).toBeGreaterThan(200);
    expect(r).toBeLessThan(80);
    expect(grayish(original(0.25, 0.2))).toBe(true);
    // Край рамки — жёлтый.
    const edge = marked(0.5, 0.5);
    expect(edge[0]).toBeGreaterThan(200);
    expect(edge[1]).toBeGreaterThan(160);
    expect(edge[2]).toBeLessThan(80);
    // Внутри рамки — красноватая заливка области.
    const inside = marked(0.62, 0.5);
    expect(inside[0]).toBeGreaterThan(inside[2]! + 40);
  });

  it("«Только картинка с пометками» — одна картинка: копия с пометками, без оригинала", async () => {
    const area = (await editAreaOf(await maskPng(null), W, H, [box, arrow]))!;
    const { references } = await editInputsOf(await grey(), area, [box, arrow], { notesOnly: true });
    expect(references).toHaveLength(1);
    const [r, , b] = (await pixelsOf(references[0]!))(0.25, 0.2);
    expect(b).toBeGreaterThan(200);
    expect(r).toBeLessThan(80);
    // Без пометок галочка не действует: две картинки.
    expect((await editInputsOf(await grey(), area, [], { notesOnly: true })).references).toHaveLength(2);
  });

  it("правка всей картинки — без красной заливки, только пометки", async () => {
    const area = (await editAreaOf(await maskPng(null), W, H, [arrow]))!;
    const { references } = await editInputsOf(await grey(), area, [arrow]);
    const marked = await pixelsOf(references[1]!);
    for (const at of [[0.05, 0.9], [0.9, 0.9], [0.5, 0.5]] as const) expect(grayish(marked(at[0], at[1])), `${at}: ${marked(at[0], at[1])}`).toBe(true);
  });

  it("подпись нарисована на копии", async () => {
    // Картинка крупнее: на 200 × 120 буквы в пиксель толщиной, и WebP размывает их цвет.
    const big = await sharp({ create: { width: W * 4, height: H * 4, channels: 3, background: "#808080" } }).png().toBuffer();
    const area = (await editAreaOf(await maskPng(null), W, H, [label]))!;
    const { references } = await editInputsOf(big, area, [label]);
    const marked = await pixelsOf(references[1]!);
    let red = 0;
    for (let x = 0.1; x < 0.45; x += 0.005) for (let y = 0.7; y < 0.85; y += 0.01) {
      const [r, g] = marked(x, y);
      if (r! > 200 && g! < 100) red++;
    }
    expect(red).toBeGreaterThan(3);
  });
});
