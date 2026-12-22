import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Reference } from "@shared/api/references";
import { videoModelById } from "@shared/video-models";
import { promptBar } from "@/features/prompt-bar/store";
import { addFrameFile, addResultAsFrame, removeFrame, setReferenceAsFrame } from "@/features/references/frames";
import { referenceFromResult } from "@/features/references/from-result";
import { readImageSize } from "@/features/references/uploads";

// Кадр проверяется по тому, что уйдёт поставщику: картинка крупнее 2048 перед отправкой ужимается.

vi.mock("@/features/prompt-bar/store", () => ({
  promptBar: { videoModel: vi.fn(), setFrame: vi.fn(), clearFrame: vi.fn(), setMode: vi.fn() },
}));

vi.mock("@/features/references/from-result", () => ({ referenceFromResult: vi.fn() }));

vi.mock("@/features/references/uploads", () => ({
  promptReferenceOf: (reference: Reference) => reference,
  readImageSize: vi.fn(async () => ({ width: 1920, height: 1080 })),
  whileChecking: <T>(check: Promise<T>) => check,
  uploadFile: vi.fn(async (_file: File, _onError: unknown, onUploaded: (reference: Reference) => void) =>
    onUploaded({ ...reference(1920, 1080), bytes: 1024 * 1024 }),
  ),
}));

const reference = (width: number, height: number): Reference => ({
  id: "00000000-0000-7000-8000-000000000001",
  kind: "image",
  thumbUrl: null,
  width,
  height,
  durationMs: null,
  bytes: null,
  source: "result",
});

describe("setReferenceAsFrame", () => {
  it("картинка 4K из ленты — кадр Gemini Omni (длинная сторона до 4096): после ужатия она 2048", () => {
    vi.mocked(promptBar.videoModel).mockReturnValue(videoModelById("gemini-omni-flash-1.1")!);
    expect(() => setReferenceAsFrame(reference(5504, 3072), "first")).not.toThrow();
    expect(promptBar.setFrame).toHaveBeenCalledOnce();
  });

  it("слишком вытянутая после ужатия — отказ по короткой стороне", () => {
    vi.mocked(promptBar.videoModel).mockReturnValue(videoModelById("gemini-omni-flash-1.1")!);
    expect(() => setReferenceAsFrame(reference(8000, 300), "first")).toThrow(/слишком маленький/);
  });
});

describe("addFrameFile", () => {
  it("тяжёлый исходник не отклоняется до загрузки: сервер ужмёт его, вес проверяется по загруженному", async () => {
    vi.mocked(promptBar.videoModel).mockReturnValue(videoModelById("gemini-omni-flash-1.1")!);
    vi.mocked(promptBar.setFrame).mockClear();
    const onError = vi.fn();
    const photo = new File([new Uint8Array(8 * 1024 * 1024)], "photo.jpg", { type: "image/jpeg" });
    await addFrameFile("first", photo, onError);
    expect(onError).not.toHaveBeenCalled();
    expect(promptBar.setFrame).toHaveBeenCalledOnce();
  });
});

describe("последний выбор места кадра", () => {
  /** Ответ, который приходит, когда скажем. */
  function later<T>() {
    let answer!: (value: T) => void;
    const promise = new Promise<T>((resolve) => (answer = resolve));
    return { promise, answer };
  }
  const placed = () => vi.mocked(promptBar.setFrame).mock.calls.map(([slot, frame]) => [slot, frame.id]);
  const other = { ...reference(1920, 1080), id: "00000000-0000-7000-8000-000000000002" };

  beforeEach(() => {
    vi.mocked(promptBar.videoModel).mockReturnValue(videoModelById("gemini-omni-flash-1.1")!);
    vi.mocked(promptBar.setFrame).mockClear();
  });

  it("работа из ленты, ставшая кадром позже другого выбора, его не перетирает", async () => {
    const slow = later<Reference>();
    vi.mocked(referenceFromResult).mockReturnValueOnce(slow.promise);
    const fromFeed = addResultAsFrame("result-id", "first", "image");
    setReferenceAsFrame(other, "first");
    slow.answer(reference(1920, 1080));
    await fromFeed;
    expect(placed()).toEqual([["first", other.id]]);
  });

  it("файл кадра, проверенный после «Убрать кадр», кадр не ставит", async () => {
    const size = later<{ width: number; height: number } | null>();
    vi.mocked(readImageSize).mockReturnValueOnce(size.promise);
    const onError = vi.fn();
    const added = addFrameFile("last", new File([new Uint8Array(10)], "photo.jpg", { type: "image/jpeg" }), onError);
    removeFrame("last");
    size.answer({ width: 1920, height: 1080 });
    await added;
    expect(placed()).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(promptBar.clearFrame).toHaveBeenCalledWith("last");
  });

  it("выбор одного места не отменяет другое", async () => {
    const slow = later<Reference>();
    vi.mocked(referenceFromResult).mockReturnValueOnce(slow.promise);
    const fromFeed = addResultAsFrame("result-id", "first", "image");
    setReferenceAsFrame(other, "last");
    slow.answer(reference(1920, 1080));
    await fromFeed;
    expect(placed()).toEqual([["last", other.id], ["first", reference(1920, 1080).id]]);
  });
});
