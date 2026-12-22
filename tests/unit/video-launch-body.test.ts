import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { publicCatalog } from "@shared/catalog";
import { launchRequestSchema } from "@shared/api/generations";
import { videoCatalog, videoModelById, videoPricing } from "@shared/video-models";
import { planVideo } from "@shared/video-plan";
import { videoPriceVersion } from "@shared/video-pricing";
import { draftMention } from "@shared/prompt-mentions";

// Запуск видео из панели: тело запроса собирается по `planVideo`, цена на кнопке = цена в запросе.

const apiCalls: { path: string; body: Record<string, unknown> }[] = [];
let apiFailure: unknown = null;
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  apiWithStatus: vi.fn(async (path: string, init: RequestInit) => {
    apiCalls.push({ path, body: JSON.parse(String(init.body)) });
    if (apiFailure) throw apiFailure;
    return { data: { generation: { id: "g" }, results: [], balance: 777 }, status: 201 };
  }),
}));
const freshBootstrap = vi.fn();
vi.mock("@/lib/bootstrap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/bootstrap")>()),
  fetchBootstrapUntil: freshBootstrap,
}));
vi.mock("@/features/feed/cache", () => ({ prependPending: vi.fn() }));

const catalog = publicCatalog(1);
const studio = { ...catalog, video: { priceVersion: videoPriceVersion(catalog.markup, videoCatalog), models: videoCatalog } };
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const image = (n: number, width = 1280, height = 720) => ({ id: id(n), thumbUrl: null, source: "upload" as const, width, height });

async function loadStore() {
  vi.resetModules();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  const { promptBar } = await import("@/features/prompt-bar/store");
  const launch = await import("@/features/prompt-bar/launch");
  const { ApiRequestError } = await import("@/lib/api");
  promptBar.setCatalog(studio);
  promptBar.setMode("video");
  return { promptBar, ...launch, ApiRequestError };
}

beforeEach(() => {
  apiCalls.length = 0;
  apiFailure = null;
  freshBootstrap.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("запуск видео из панели", () => {
  it("без кадров: тело — только параметры плана, кадров и референсов нет, цена = цена плана", async () => {
    const { promptBar, launchGeneration } = await loadStore();
    promptBar.setPrompt("волна разбивается о скалу");
    promptBar.setVideoSettings({ modelId: "minimax-h3", resolution: "480p", duration: 5, count: 2 }, studio);
    const result = await launchGeneration(new QueryClient(), promptBar.get(), studio);
    expect(result).toEqual({ ok: true });

    const plan = planVideo(videoModelById("minimax-h3")!, { frames: {}, references: [], duration: 5, resolution: "480p", aspect: promptBar.get().video.aspect, count: 2, sound: true }, videoPricing(1));
    const { path, body } = apiCalls[0]!;
    expect(path).toBe("/api/generations");
    expect(body).toMatchObject({
      kind: "video",
      prompt: "волна разбивается о скалу",
      modelId: "minimax-h3",
      duration: 5,
      resolution: "480p",
      aspect: plan.chosen.aspect,
      count: 2,
      referenceIds: [],
      expectedPrice: plan.price.total,
    });
    expect(body).not.toHaveProperty("firstFrameId");
    expect(body).not.toHaveProperty("lastFrameId");
    expect(body).not.toHaveProperty("quality");
    expect(launchRequestSchema.safeParse(body).success).toBe(true);
  });

  it("MiniMax H3 480p 5 с — цена на кнопке совпадает с планом", async () => {
    const { promptBar, videoPriceTotalOf } = await loadStore();
    promptBar.setVideoSettings({ modelId: "minimax-h3", resolution: "480p", duration: 5, count: 1 }, studio);
    const expected = planVideo(videoModelById("minimax-h3")!, { frames: {}, references: [], duration: 5, resolution: "480p", aspect: promptBar.get().video.aspect, count: 1 }, videoPricing(1)).price.total;
    expect(videoPriceTotalOf(promptBar.get(), studio)).toBe(expected);
  });

  it("с кадрами и референсами уходит то, что оставил planVideo: Seedance не сочетает кадры с референсами", async () => {
    const { promptBar, launchGeneration } = await loadStore();
    promptBar.setPrompt("оживи");
    promptBar.setVideoSettings({ modelId: "seedance-2.5" }, studio);
    promptBar.setFrame("first", image(1));
    promptBar.addReference(image(2));
    await launchGeneration(new QueryClient(), promptBar.get(), studio);
    const { body } = apiCalls[0]!;
    expect(body.firstFrameId).toBe(id(1));
    expect(body.referenceIds).toEqual([]);
  });

  it("последний кадр без первого не уходит; у модели без выбора звука поля sound нет", async () => {
    const { promptBar, launchGeneration } = await loadStore();
    promptBar.setPrompt("переход");
    promptBar.setVideoSettings({ modelId: "minimax-h3" }, studio);
    promptBar.setFrame("last", image(3));
    await launchGeneration(new QueryClient(), promptBar.get(), studio);
    const { body } = apiCalls[0]!;
    expect(body).not.toHaveProperty("lastFrameId");
    expect(body).not.toHaveProperty("sound");
  });

  it("у модели с выбором звука — sound из настроек", async () => {
    const { promptBar, launchGeneration } = await loadStore();
    promptBar.setPrompt("шторм");
    promptBar.setVideoSettings({ modelId: "veo-3.1-fast", sound: false }, studio);
    await launchGeneration(new QueryClient(), promptBar.get(), studio);
    expect(apiCalls[0]!.body.sound).toBe(false);
  });

  it("запрос с первым кадром можно не писать, без кадра — нельзя", async () => {
    const { promptBar, videoRunBlocker } = await loadStore();
    promptBar.setVideoSettings({ modelId: "kling-4.0" }, studio);
    expect(videoRunBlocker(promptBar.get(), studio)).toBe("empty_prompt");
    promptBar.setFrame("first", image(1));
    expect(videoRunBlocker(promptBar.get(), studio)).toBeNull();
  });

  it("картинка 4K первым кадром Gemini Omni: добавлена — и запуск доступен, размер считается после ужатия", async () => {
    const { promptBar, videoRunBlocker } = await loadStore();
    const { setReferenceAsFrame } = await import("@/features/references/frames");
    promptBar.setPrompt("оживи");
    promptBar.setVideoSettings({ modelId: "gemini-omni-flash-1.1" }, studio);
    setReferenceAsFrame(
      { ...image(1, 5504, 3072), kind: "image", durationMs: null, bytes: null, thumbUrl: null, source: "result" },
      "first",
    );
    expect(promptBar.get().video.frames.first?.id).toBe(id(1));
    expect(videoRunBlocker(promptBar.get(), studio)).toBeNull();
  });

  it("кадр меньше допустимого для модели блокирует запуск", async () => {
    const { promptBar, videoRunBlocker } = await loadStore();
    promptBar.setPrompt("оживи");
    promptBar.setFrame("first", image(1, 20, 20));
    expect(videoRunBlocker(promptBar.get(), studio)).toBe("frame_rejected");
  });

  it("409 price_changed: каталог обновлён из свежего ответа, баланс из него не пишется, сообщение как у картинок", async () => {
    const { promptBar, launchGeneration, ApiRequestError } = await loadStore();
    promptBar.setPrompt("шторм");
    apiFailure = new ApiRequestError(409, { error: "price_changed", message: "Цена изменилась" });
    const freshCatalog = { ...studio, markup: studio.markup + 1 };
    freshBootstrap.mockResolvedValue({ catalog: freshCatalog, balance: 3 });
    const client = new QueryClient();
    // Пока шёл ответ каталога, событие balance принесло число новее: оно остаётся вместе с видами кредитов.
    client.setQueryData(["balance"], 500);
    const result = await launchGeneration(client, promptBar.get(), studio);
    expect(result).toEqual({ ok: false, message: "Цена изменилась. Проверьте и запустите ещё раз" });
    expect(client.getQueryData(["catalog"])).toBe(freshCatalog);
    expect(client.getQueryData(["balance"])).toBe(500);
  });

  it("501 до V4: общая ошибка сервера показывается как есть", async () => {
    const { promptBar, launchGeneration, ApiRequestError } = await loadStore();
    promptBar.setPrompt("шторм");
    apiFailure = new ApiRequestError(501, { error: "not_implemented", message: "Видео пока недоступно" });
    expect(await launchGeneration(new QueryClient(), promptBar.get(), studio)).toEqual({ ok: false, message: "Видео пока недоступно" });
  });
});

describe("ссылки на референсы в промпте видео", () => {
  it("уходят текстом «@Image_N» с номером среди отправленных референсов", async () => {
    const { promptBar, launchGeneration } = await loadStore();
    promptBar.setVideoSettings({ modelId: "seedance-2.5" }, studio);
    promptBar.addReference(image(1));
    promptBar.addReference(image(2));
    promptBar.setPrompt(`${draftMention("image", id(2))} в стиле ${draftMention("image", id(1))}`);
    await launchGeneration(new QueryClient(), promptBar.get(), studio);
    expect(apiCalls[0]!.body).toMatchObject({ prompt: "@Image_2 в стиле @Image_1", referenceIds: [id(1), id(2)] });
  });

  it("ссылка на референс, который модель не возьмёт, — запуск не уходит, понятная причина", async () => {
    const { promptBar, launchGeneration, promptIssueOf } = await loadStore();
    promptBar.setVideoSettings({ modelId: "seedance-2.5" }, studio);
    promptBar.setFrame("first", image(1));
    promptBar.addReference(image(2));
    promptBar.setPrompt(`оживи как ${draftMention("image", id(2))}`);
    expect(promptIssueOf(promptBar.get(), studio)).toMatch(/@Image_1 не уйдёт в модель/);
    const result = await launchGeneration(new QueryClient(), promptBar.get(), studio);
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/не уйдёт в модель/) });
    expect(apiCalls).toEqual([]);
  });

  it("аудио-референсы считаются отдельно от картинок при проверке длины промпта", async () => {
    const { promptBar, promptIssueOf } = await loadStore();
    promptBar.setVideoSettings({ modelId: "wan-2.6" }, studio);
    promptBar.addReference({ id: id(1), thumbUrl: null, source: "upload", kind: "audio", durationMs: 5000, bytes: 1000 });
    // Лимит Wan 2.6 — 1500 символов. «@Audio_1» (8) переводится в «reference audio 1» (17).
    const exactLimitPrompt = `${"a".repeat(1_482)} ${draftMention("audio", id(1))}`;
    promptBar.setPrompt(exactLimitPrompt);
    expect(promptIssueOf(promptBar.get(), studio)).toBeNull();

    // На один символ длиннее — уже выше лимита.
    promptBar.setPrompt(`${"a".repeat(1_483)} ${draftMention("audio", id(1))}`);
    expect(promptIssueOf(promptBar.get(), studio)).not.toBeNull();
  });
});
