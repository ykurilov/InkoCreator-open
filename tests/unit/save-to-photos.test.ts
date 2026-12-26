import { describe, expect, it, vi } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import { pickDownloadFormat, runShareSave, saveOtherFormatViaShare } from "@/features/viewer/SaveResultButton";
import { photoFileStore, photoFileUrl, savesThroughShare, shareFile, type ShareNavigator, type ShareOutcome } from "@/features/viewer/save-to-photos";

// «Сохранить» на iPhone и iPad: ссылка-скачивание там в «Фото» не кладёт (а с экрана «Домой» не делает ничего),
// поэтому файл заранее загружается и отдаётся окну «Поделиться» прямо от касания.

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36";

const nav = (patch: Partial<ShareNavigator> = {}): ShareNavigator => ({
  userAgent: IPHONE,
  maxTouchPoints: 5,
  share: vi.fn(async () => undefined),
  canShare: vi.fn(() => true),
  ...patch,
});

const png = () => new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });

describe("где сохранять через «Поделиться»", () => {
  it("iPhone и iPad (в том числе iPad с видом компьютера) — да", () => {
    expect(savesThroughShare(nav())).toBe(true);
    expect(savesThroughShare(nav({ userAgent: IPAD_DESKTOP }))).toBe(true);
  });

  it("Mac, Android и iPhone без отправки файлов — нет: там остаётся обычное скачивание", () => {
    expect(savesThroughShare(nav({ userAgent: IPAD_DESKTOP, maxTouchPoints: 0 }))).toBe(false);
    expect(savesThroughShare(nav({ userAgent: ANDROID }))).toBe(false);
    expect(savesThroughShare(nav({ canShare: undefined }))).toBe(false);
    expect(savesThroughShare(nav({ canShare: () => false }))).toBe(false);
  });
});

describe("окно «Поделиться» с файлом", () => {
  it("открывается сразу, в том же касании, и получает только файл", async () => {
    const browser = nav();
    const file = png();
    const outcome = shareFile(file, browser);
    expect(browser.share).toHaveBeenCalledWith({ files: [file] });
    await expect(outcome).resolves.toBe("saved");
  });

  it("закрыл окно — не ошибка; касание истекло — просим нажать ещё раз; файл не берёт — скачать иначе", async () => {
    const rejecting = (name: string) => nav({ share: vi.fn(async () => Promise.reject(new DOMException("x", name))) });
    await expect(shareFile(png(), rejecting("AbortError"))).resolves.toBe("cancelled");
    await expect(shareFile(png(), rejecting("NotAllowedError"))).resolves.toBe("needs-tap");
    await expect(shareFile(png(), rejecting("DataError"))).resolves.toBe("failed");
    const refusing = nav({ canShare: () => false });
    await expect(shareFile(png(), refusing)).resolves.toBe("unsupported");
    expect(refusing.share).not.toHaveBeenCalled();
  });
});

describe("загрузка файла для «Фото»", () => {
  const response = (body: string, type: string, name: string) =>
    new Response(body, { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${name}"` } });

  it("берёт копию для «Фото» с типом и именем от сервера и после загрузки отдаёт её без ожидания", async () => {
    const fetchFile = vi.fn(async () => response("png", "image/png", "inkocreator-2026-11-17-r1.png"));
    const store = photoFileStore(fetchFile);
    expect(store.loaded("r1")).toBeUndefined();
    const file = await store.preload("r1");
    expect(fetchFile).toHaveBeenCalledWith(photoFileUrl("r1"), expect.anything());
    expect(photoFileUrl("r1")).toBe("/api/results/r1/download?for=photos");
    expect(file).toMatchObject({ name: "inkocreator-2026-11-17-r1.png", type: "image/png" });
    expect(store.loaded("r1")).toBe(file);
  });

  it("два запроса одной работы — одна загрузка; сбой не запоминается, повтор грузит снова", async () => {
    const fetchFile = vi
      .fn<(url: string) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(response("mp4", "video/mp4", "v.mp4"));
    const store = photoFileStore(fetchFile);
    const [first, second] = [store.preload("v"), store.preload("v")];
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(store.loaded("v")).toBeUndefined();
    await expect(store.preload("v")).resolves.toMatchObject({ name: "v.mp4", type: "video/mp4" });
  });

  it("PNG и JPEG одной работы — разные файлы: каждый грузится своей ссылкой и помнится отдельно", async () => {
    const fetchFile = vi.fn(async (url: string) =>
      url.includes("format=jpeg") ? response("jpg", "image/jpeg", "r1.jpg") : response("png", "image/png", "r1.png"),
    );
    const store = photoFileStore(fetchFile);
    await expect(store.preload("r1", "jpeg")).resolves.toMatchObject({ name: "r1.jpg", type: "image/jpeg" });
    expect(store.loaded("r1")).toBeUndefined();
    await expect(store.preload("r1")).resolves.toMatchObject({ name: "r1.png" });
    expect(store.loaded("r1", "jpeg")).toMatchObject({ name: "r1.jpg" });
    expect(fetchFile).toHaveBeenCalledTimes(2);
  });

  it("держит в памяти несколько последних файлов, старые забывает", async () => {
    const store = photoFileStore(async () => response("x", "image/png", "x.png"), 2);
    await store.preload("a");
    await store.preload("b");
    await store.preload("c");
    expect(store.loaded("a")).toBeUndefined();
    expect(store.loaded("b")).toBeDefined();
    expect(store.loaded("c")).toBeDefined();
  });
});

describe("сохранение другого формата через Share Sheet (SaveOtherFormatRow)", () => {
  const readyImage: FeedItem = {
    id: "r-save-1",
    generationId: "g-1",
    status: "ready",
    kind: "image",
    width: 1024,
    height: 1024,
    thumbhash: null,
    thumbUrl: "/t.webp",
    previewUrl: "/p.webp",
    isFavorite: false,
    modelId: "gpt-image-2.5-flare",
    prompt: "тест",
    failure: null,
    createdAt: "2026-12-20T10:00:00.000Z",
  };

  it("при saved и unsupported возвращает true, запоминает формат и закрывает панель (onDone)", async () => {
    const file = png();
    const store = { loaded: () => file, preload: vi.fn(async () => file) };

    for (const outcome of ["saved", "unsupported"] as const) {
      const toast = { show: vi.fn(), dismiss: vi.fn() };
      const download = vi.fn();
      const remember = vi.fn();
      const onDone = vi.fn();

      const ok = await saveOtherFormatViaShare(
        (format) => runShareSave({ item: readyImage, format, toast, store, share: async () => outcome, download }),
        "jpeg",
        { remember, onDone },
      );

      expect(ok).toBe(true);
      expect(remember).toHaveBeenCalledWith("jpeg");
      expect(onDone).toHaveBeenCalledTimes(1);
      if (outcome === "unsupported") expect(download).toHaveBeenCalledTimes(1);
    }
  });

  it("при cancelled, needs-tap, failed и ошибке загрузки возвращает false и не закрывает панель", async () => {
    const file = png();
    const loadedStore = { loaded: () => file, preload: vi.fn(async () => file) };

    for (const outcome of ["cancelled", "needs-tap", "failed"] as ShareOutcome[]) {
      const toast = { show: vi.fn(), dismiss: vi.fn() };
      const remember = vi.fn();
      const onDone = vi.fn();

      const ok = await saveOtherFormatViaShare(
        (format) => runShareSave({ item: readyImage, format, toast, store: loadedStore, share: async () => outcome }),
        "jpeg",
        { remember, onDone },
      );

      expect(ok).toBe(false);
      expect(remember).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
      if (outcome === "cancelled") expect(toast.show).not.toHaveBeenCalled();
      else expect(toast.show).toHaveBeenCalledTimes(1);
    }

    // Ошибка загрузки файла
    const failingStore = { loaded: () => undefined, preload: vi.fn(async () => { throw new Error("network"); }) };
    const toast = { show: vi.fn(), dismiss: vi.fn() };
    const remember = vi.fn();
    const onDone = vi.fn();
    const ok = await saveOtherFormatViaShare(
      (format) => runShareSave({ item: readyImage, format, toast, store: failingStore, share: async () => "saved" }),
      "jpeg",
      { remember, onDone },
    );
    expect(ok).toBe(false);
    expect(toast.show).toHaveBeenCalledTimes(1);
    expect(remember).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("после needs-tap успешное повторное нажатие «Сохранить» в тосте запоминает формат и вызывает onDone", async () => {
    const file = png();
    const store = { loaded: () => file, preload: vi.fn(async () => file) };
    let toastAction: (() => void) | undefined;
    const toast = {
      show: vi.fn((opts: { onAction?: () => void }) => {
        toastAction = opts.onAction;
        return "toast-1";
      }),
      dismiss: vi.fn(),
    };
    const share = vi
      .fn<(f: File) => Promise<ShareOutcome>>()
      .mockResolvedValueOnce("needs-tap")
      .mockResolvedValueOnce("saved");
    const remember = vi.fn();
    const onDone = vi.fn();

    const ok = await saveOtherFormatViaShare(
      (format, options) => runShareSave({ item: readyImage, format, toast, store, share, onSuccess: options?.onSuccess }),
      "jpeg",
      { remember, onDone },
    );

    expect(ok).toBe(false);
    expect(remember).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(toastAction).toBeTypeOf("function");

    toastAction!();
    await vi.waitFor(() => {
      expect(remember).toHaveBeenCalledTimes(1);
      expect(remember).toHaveBeenCalledWith("jpeg");
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("при выборе формата через pick на iOS не запоминает формат при отмене и запоминает только после успеха (включая повтор из тоста)", async () => {
    const file = png();
    const store = { loaded: () => file, preload: vi.fn(async () => file) };

    // 1. Отмена системного окна Share Sheet — формат НЕ запоминается.
    const cancelToast = { show: vi.fn(), dismiss: vi.fn() };
    const cancelRemember = vi.fn();
    pickDownloadFormat({
      format: "jpeg",
      viaShare: true,
      save: (format, options) =>
        runShareSave({ item: readyImage, format, toast: cancelToast, store, share: async () => "cancelled", onSuccess: options?.onSuccess }),
      download: vi.fn(),
      remember: cancelRemember,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelRemember).not.toHaveBeenCalled();

    // 2. Повтор через тост (needs-tap → saved) — формат запоминается только после успешного повтора.
    let retryAction: (() => void) | undefined;
    const retryToast = {
      show: vi.fn((opts: { onAction?: () => void }) => {
        retryAction = opts.onAction;
        return "toast-2";
      }),
      dismiss: vi.fn(),
    };
    const retryShare = vi
      .fn<(f: File) => Promise<ShareOutcome>>()
      .mockResolvedValueOnce("needs-tap")
      .mockResolvedValueOnce("saved");
    const retryRemember = vi.fn();
    pickDownloadFormat({
      format: "jpeg",
      viaShare: true,
      save: (format, options) =>
        runShareSave({ item: readyImage, format, toast: retryToast, store, share: retryShare, onSuccess: options?.onSuccess }),
      download: vi.fn(),
      remember: retryRemember,
    });
    await vi.waitFor(() => {
      expect(retryAction).toBeTypeOf("function");
    });
    expect(retryRemember).not.toHaveBeenCalled();

    retryAction!();
    await vi.waitFor(() => {
      expect(retryRemember).toHaveBeenCalledTimes(1);
      expect(retryRemember).toHaveBeenCalledWith("jpeg");
    });
  });
});
