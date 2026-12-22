import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { normalizeRecipe } from "@shared/photo-edit/recipe";

// Сохранения по рецепту идут по одному (specs/018-image-lightroom): потоков на все сохранения два, вместе они не
// быстрее, а памяти берут вдвое. Ошибка одного не держит очередь.

const events: string[] = [];
let calls = 0;
vi.mock("@server/image-edit/render", () => ({
  renderRecipe: async (source: { buffer: SharedArrayBuffer; width: number; height: number; channels: 3 | 4 }) => {
    const call = (calls += 1);
    events.push(`начало ${call}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    events.push(`конец ${call}`);
    if (call === 1) throw new Error("сбой первого");
    return source;
  },
}));

const { editImageFile } = await import("@server/image-edit/pixels");

describe("очередь сохранений по рецепту", () => {
  it("второе начинается, когда первое закончилось, даже если первое упало", async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#808080" } }).png().toBuffer();
    const recipe = normalizeRecipe({ v: 2, global: { exposure: 50 } });
    const results = await Promise.allSettled([editImageFile(png, { recipe }), editImageFile(png, { recipe })]);
    expect(events).toEqual(["начало 1", "конец 1", "начало 2", "конец 2"]);
    // Какое из двух сохранений первым дойдёт до отрисовки, решает разбор файла — порядок не важен, важен итог.
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});
