import { describe, expect, it } from "vitest";
import { withUploadedImages } from "@server/generation/task-images";
import type { ImageTask, VideoTask } from "@server/providers/types";

// Картинки-входы задачи до отправки грузятся в хранилище поставщика: все разом, одинаковые — один раз.

const A = "data:image/png;base64,AAAA";
const B = "data:image/webp;base64,BBBB";

/** Загрузка, которую тест отпускает сам: видно, сколько загрузок идёт одновременно. */
function heldUploads() {
  const started: string[] = [];
  const pending: (() => void)[] = [];
  const upload = (dataUri: string) =>
    new Promise<string>((resolve) => {
      started.push(dataUri);
      pending.push(() => resolve(`https://im.runware.ai/${dataUri.slice(-4)}`));
    });
  const releaseAll = () => pending.splice(0).forEach((release) => release());
  return { started, upload, releaseAll };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const imageTask = (patch: Partial<ImageTask> = {}): ImageTask => ({
  taskId: "t",
  modelId: "ideogram-4.6",
  prompt: "p",
  resolution: "2K",
  count: 1,
  references: [],
  ...patch,
});

describe("withUploadedImages", () => {
  it("референсы грузятся одновременно; одинаковые — одной загрузкой", async () => {
    const h = heldUploads();
    const done = withUploadedImages(imageTask({ references: [{ referenceId: "r1", dataUri: A }, { dataUri: B }, { dataUri: A }] }), h.upload);
    await flush();
    expect(h.started.sort()).toEqual([A, B].sort());
    h.releaseAll();
    const task = await done;
    expect(task.references).toEqual([
      { referenceId: "r1", dataUri: A, url: "https://im.runware.ai/AAAA" },
      { dataUri: B, url: "https://im.runware.ai/BBBB" },
      { dataUri: A, url: "https://im.runware.ai/AAAA" },
    ]);
  });

  it("видео: кадры и референсы грузятся одновременно", async () => {
    const h = heldUploads();
    const video: VideoTask = {
      kind: "video",
      taskId: "t",
      modelId: "kling-3.0-pro",
      prompt: "",
      duration: 5,
      size: null,
      frames: [{ slot: "first", dataUri: A }],
      references: [{ dataUri: B }],
      count: 1,
    };
    const done = withUploadedImages(video, h.upload);
    await flush();
    expect(h.started.sort()).toEqual([A, B]);
    h.releaseAll();
    const task = await done;
    expect(task.frames).toEqual([{ slot: "first", dataUri: A, url: "https://im.runware.ai/AAAA" }]);
    expect(task.references).toEqual([{ dataUri: B, url: "https://im.runware.ai/BBBB" }]);
  });

  it("уже загруженное и не data URI не грузится; без картинок — без загрузок", async () => {
    const h = heldUploads();
    const task = await withUploadedImages(imageTask({ references: [{ dataUri: A, url: "https://cdn/a" }] }), h.upload);
    expect(h.started).toEqual([]);
    expect(task.references).toEqual([{ dataUri: A, url: "https://cdn/a" }]);
  });

  it("одна загрузка не удалась — ошибка этой загрузки", async () => {
    const failing = async (dataUri: string) => {
      if (dataUri === B) throw new Error("не загрузилась");
      return "https://im.runware.ai/x";
    };
    await expect(withUploadedImages(imageTask({ references: [{ dataUri: A }, { dataUri: B }] }), failing)).rejects.toThrow("не загрузилась");
  });
});
