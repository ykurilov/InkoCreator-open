import { afterEach, describe, expect, it, vi } from "vitest";
import { publicCatalog } from "@shared/catalog";
import type { GenerationDetails } from "@shared/api/generations";
import { videoCatalog, videoModelById } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import { draftMention } from "@shared/prompt-mentions";

// Черновик из localStorage и «Повторить» могли прийти со старым каталогом. Как только каталог известен,
// параметры приведены к нему: цена считается, и кнопка «Создать» не гаснет без объяснения.

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

const catalog = publicCatalog(1);

function stubStorage(saved: Map<string, string>) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
}

async function storeWithDraft(draft: unknown) {
  vi.resetModules();
  stubStorage(new Map([["yk-prompt-draft:anna", JSON.stringify(draft)]]));
  const store = await import("@/features/prompt-bar/store");
  const launch = await import("@/features/prompt-bar/launch");
  store.promptBar.setUser("anna");
  return { ...store, priceTotalOf: launch.priceTotalOf };
}

afterEach(() => vi.unstubAllGlobals());

describe("панель промпта под текущий каталог", () => {
  it("черновик с убранной моделью и чужими параметрами — к модели по умолчанию, цена считается", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft({
      prompt: "кот",
      modelId: "retired-model",
      quality: "ultra",
      resolution: "8K",
      aspect: "7:1",
      count: 99,
    });
    promptBar.setCatalog(catalog);
    const state = promptBar.get();
    const model = catalog.models.find((m) => m.id === state.modelId)!;
    expect(state.modelId).toBe("gpt-image-2.6-sunburst");
    expect(state.prompt).toBe("кот");
    expect(model.resolutions).toContain(state.resolution);
    expect(model.aspects).toContain(state.aspect);
    expect(state.count).toBeLessThanOrEqual(model.maxCount);
    expect(priceTotalOf(state, catalog)).not.toBeNull();
  });

  it("пропорции, которой нет у новой модели, — ближайшая по форме, цена считается", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft({ prompt: "", modelId: "nano-banana-3", resolution: "1K", aspect: "8:1", count: 1 });
    promptBar.setCatalog(catalog);
    expect(promptBar.get().aspect).toBe("8:1");
    promptBar.setSettings({ modelId: "gpt-image-2.6-sunburst" }, catalog);
    expect(promptBar.get().aspect).toBe("21:9");
    expect(priceTotalOf(promptBar.get(), catalog)).not.toBeNull();
    promptBar.setSettings({ modelId: "flux-3-image", aspect: "1:2" }, catalog);
    expect(promptBar.get().aspect).toBe("1:2");
    promptBar.setSettings({ modelId: "nano-banana-pro" }, catalog);
    expect(promptBar.get().aspect).toBe("9:16");
  });

  it("черновик для модели без выбора качества — качество убирается", async () => {
    const { promptBar } = await storeWithDraft({ prompt: "", modelId: "nano-banana-pro", quality: "high", resolution: "2K", aspect: "1:1", count: 1 });
    promptBar.setCatalog(catalog);
    expect(promptBar.get().quality).toBeUndefined();
  });

  it("«Повторить» с параметрами, которых у модели больше нет, — приведены к модели", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    const ideogram = catalog.models.find((m) => m.id === "ideogram-4.5")!;
    const generation: Pick<GenerationDetails, "prompt" | "modelId" | "params" | "count" | "references"> = {
      prompt: "повтор",
      modelId: ideogram.id,
      params: { quality: "max", resolution: "4K", aspect: "16:9", width: 1, height: 1 },
      count: 20,
      references: [],
    };
    promptBar.fillFrom(generation);
    const state = promptBar.get();
    expect(state.modelId).toBe(ideogram.id);
    expect(ideogram.resolutions).toContain(state.resolution);
    expect(ideogram.qualities.map((q) => q.id)).toContain(state.quality);
    expect(state.count).toBeLessThanOrEqual(ideogram.maxCount);
    expect(priceTotalOf(state, catalog)).not.toBeNull();
  });
});

describe("«Авто» в панели промпта", () => {
  const ref = { id: "00000000-0000-4000-8000-000000000001", thumbUrl: null, source: "upload" as const };

  it("по умолчанию — «Авто», цена считается", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    expect(promptBar.get()).toMatchObject({ aspect: "auto", resolution: "1K" });
    expect(priceTotalOf(promptBar.get(), catalog)).not.toBeNull();
  });

  it("новое разрешение, при котором «Авто» нет, — пропорция уступает; выбор «Авто» — уступает разрешение", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.setSettings({ resolution: "2K" }, catalog);
    expect(promptBar.get()).toMatchObject({ resolution: "2K", aspect: "1:1" });
    promptBar.setSettings({ aspect: "auto" }, catalog);
    expect(promptBar.get()).toMatchObject({ resolution: "1K", aspect: "auto" });
  });

  it("Nano Banana: «Авто» 4K с референсом; референс убрали — «Авто» остаётся, разрешение 1K", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.addReference(ref);
    promptBar.setSettings({ modelId: "nano-banana-2.1", resolution: "4K" }, catalog);
    expect(promptBar.get()).toMatchObject({ resolution: "4K", aspect: "auto" });
    promptBar.removeReference(ref.id);
    expect(promptBar.get()).toMatchObject({ resolution: "1K", aspect: "auto" });
    expect(priceTotalOf(promptBar.get(), catalog)).not.toBeNull();
  });
});

describe("«Без фона» в панели промпта", () => {
  it("включается только у модели, которая умеет прозрачный фон; другая модель — снова обычный фон; цена считается", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.setSettings({ modelId: "flux-3-image" }, catalog);
    promptBar.setSettings({ background: "transparent" }, catalog);
    expect(promptBar.get().background).toBeUndefined();
    promptBar.setSettings({ modelId: "seedream-5.5" }, catalog);
    promptBar.setSettings({ background: "transparent", resolution: "2K", aspect: "auto" }, catalog);
    expect(promptBar.get()).toMatchObject({ modelId: "seedream-5.5", background: "transparent", resolution: "2K", aspect: "auto" });
    expect(priceTotalOf(promptBar.get(), catalog)).not.toBeNull();
    promptBar.setSettings({ resolution: "1K" }, catalog);
    expect(promptBar.get().background).toBe("transparent");
    promptBar.setSettings({ modelId: "seedream-5.0-pro" }, catalog);
    expect(promptBar.get().background).toBeUndefined();
  });

  it("GPT Image 2.6: «Без фона» остаётся при смене качества и 4K, цена считается; модель без прозрачности сбрасывает", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.setSettings({ modelId: "gpt-image-2.6-flare", quality: "medium" }, catalog);
    promptBar.setSettings({ background: "transparent" }, catalog);
    promptBar.setSettings({ quality: "max", resolution: "4K" }, catalog);
    expect(promptBar.get()).toMatchObject({ background: "transparent", quality: "max", resolution: "4K" });
    expect(priceTotalOf(promptBar.get(), catalog)).toBe(priceTotalOf({ ...promptBar.get(), background: undefined }, catalog));
    promptBar.setSettings({ modelId: "flux-3-image" }, catalog);
    expect(promptBar.get().background).toBeUndefined();
  });

  it("Nano Banana 3 тоже умеет «Без фона»; у Nano Banana 2.1 он сбрасывается", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.setSettings({ modelId: "nano-banana-3" }, catalog);
    promptBar.setSettings({ background: "transparent", resolution: "1K", aspect: "auto" }, catalog);
    expect(promptBar.get()).toMatchObject({ modelId: "nano-banana-3", background: "transparent", resolution: "1K", aspect: "auto" });
    expect(priceTotalOf(promptBar.get(), catalog)).not.toBeNull();
    promptBar.setSettings({ modelId: "nano-banana-2.1" }, catalog);
    expect(promptBar.get().background).toBeUndefined();
  });

  it("«Повторить» и перезагрузка сохраняют прозрачный фон", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    promptBar.fillFrom({
      prompt: "наклейка с лисой",
      modelId: "seedream-5.5",
      params: { background: "transparent", resolution: "1K", aspect: "1:1", width: 1024, height: 1024 },
      count: 1,
      references: [],
    });
    expect(promptBar.get()).toMatchObject({ modelId: "seedream-5.5", background: "transparent" });
    const saved = localStorage.getItem("yk-prompt-draft:anna")!;
    const reloaded = await storeWithDraft(JSON.parse(saved));
    reloaded.promptBar.setCatalog(catalog);
    expect(reloaded.promptBar.get()).toMatchObject({ background: "transparent", modelId: "seedream-5.5" });
  });
});

describe("черновик промпта — свой у каждого аккаунта", () => {
  const ref = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, thumbUrl: `/files/${n}.webp`, source: "upload" as const });

  it("другой аккаунт в том же браузере не видит чужой текст и фото; старый общий черновик не достаётся никому", async () => {
    vi.resetModules();
    const saved = new Map([["yk-prompt-draft", JSON.stringify({ prompt: "старый общий", references: [ref(9)] })]]);
    stubStorage(saved);
    const { promptBar } = await import("@/features/prompt-bar/store");
    promptBar.setUser("anna");
    expect(promptBar.get()).toMatchObject({ prompt: "", references: [] });
    expect(saved.has("yk-prompt-draft")).toBe(false);

    promptBar.setPrompt("секрет Анны");
    promptBar.addReference(ref(1));
    promptBar.setUser("boris");
    expect(promptBar.get()).toMatchObject({ prompt: "", references: [] });

    promptBar.setUser("anna");
    expect(promptBar.get().prompt).toBe("секрет Анны");
    expect(promptBar.get().references.map((r) => r.id)).toEqual([ref(1).id]);
  });

  it("восстановленный черновик берёт свежие ссылки миниатюр, удалённые референсы убирает, добавленные за это время не трогает", async () => {
    vi.resetModules();
    const frame = { ...ref(5), width: 1280, height: 720 };
    const draft = { prompt: "кот", references: [ref(1), ref(2)], video: { references: [ref(3)], frames: { first: frame } } };
    stubStorage(new Map([["yk-prompt-draft:anna", JSON.stringify(draft)]]));
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const { promptBar } = await import("@/features/prompt-bar/store");
    promptBar.setUser("anna");
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe("/api/references/lookup");
    expect(JSON.parse(String(init.body)).ids.sort()).toEqual([ref(1).id, ref(2).id, ref(3).id, frame.id].sort());
    promptBar.addReference(ref(7));
    const fresh = (r: { id: string }, n: number, bytes: number | null = null) => ({ id: r.id, kind: "image", thumbUrl: `/files/fresh-${n}.webp`, width: 1280, height: 720, durationMs: null, bytes, source: "upload" });
    answer(new Response(JSON.stringify({ items: [fresh(ref(1), 1, 1_500_000), fresh(frame, 5, 2_500_000)] }), { status: 200, headers: { "content-type": "application/json" } }));
    await vi.waitFor(() => expect(promptBar.get().references.map((r) => r.thumbUrl)).toEqual(["/files/fresh-1.webp", "/files/7.webp"]));
    expect(promptBar.get().references[0]).toMatchObject({ id: ref(1).id, bytes: 1_500_000, width: 1280, height: 720 });
    expect(promptBar.get().video.references).toEqual([]);
    expect(promptBar.get().video.frames.first).toMatchObject({ id: frame.id, thumbUrl: "/files/fresh-5.webp", width: 1280, bytes: 2_500_000 });
  });
});

// Режим «Видео» (FR-001, FR-004, FR-005, FR-008): запрос общий, настройки и референсы у каждого режима свои.
describe("режим «Видео» в панели промпта", () => {
  const studio = { ...catalog, video: { priceVersion: videoPriceVersion(catalog.markup, videoCatalog), models: videoCatalog } };
  const ref = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, thumbUrl: null, source: "upload" as const });
  const frame = { id: "00000000-0000-4000-8000-0000000000f1", thumbUrl: null, source: "upload" as const, width: 1280, height: 720 };

  it("по умолчанию — режим картинок; видео: первая модель, 5 с, звук включён, один вариант", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    expect(promptBar.get().mode).toBe("image");
    expect(promptBar.get().video).toMatchObject({ modelId: videoCatalog[0]!.id, duration: 5, sound: true, count: 1 });
  });

  it("запрос общий; настройки и референсы каждого режима при переключении туда и обратно остаются", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setPrompt("лиса бежит по лесу");
    promptBar.addReference(ref(1));
    promptBar.setSettings({ modelId: "nano-banana-2.1", resolution: "2K" }, catalog);

    promptBar.setMode("video");
    expect(promptBar.get()).toMatchObject({ mode: "video", prompt: "лиса бежит по лесу", references: [] });
    promptBar.addReference(ref(2));
    promptBar.setVideoSettings({ modelId: "minimax-h3", duration: 8, resolution: "768p", count: 3 }, studio);

    promptBar.setMode("image");
    expect(promptBar.get()).toMatchObject({ mode: "image", prompt: "лиса бежит по лесу", modelId: "nano-banana-2.1", resolution: "2K" });
    expect(promptBar.get().references.map((r) => r.id)).toEqual([ref(1).id]);

    promptBar.setMode("video");
    expect(promptBar.get().video).toMatchObject({ modelId: "minimax-h3", duration: 8, resolution: "768p", count: 3 });
    expect(promptBar.get().references.map((r) => r.id)).toEqual([ref(2).id]);
  });

  it("старый черновик без режима читается как режим картинок без потерь", async () => {
    const { promptBar } = await storeWithDraft({
      prompt: "кот",
      modelId: "ideogram-4.5",
      quality: "high",
      resolution: "2K",
      aspect: "16:9",
      count: 3,
      references: [ref(1)],
    });
    promptBar.setCatalog(studio);
    const state = promptBar.get();
    expect(state).toMatchObject({ mode: "image", prompt: "кот", modelId: "ideogram-4.5", aspect: "16:9", count: 3 });
    expect(state.references.map((r) => r.id)).toEqual([ref(1).id]);
    expect(state.video.references).toEqual([]);
  });

  it("черновик с видео переживает перезагрузку", async () => {
    const first = await storeWithDraft(null);
    first.promptBar.setCatalog(studio);
    first.promptBar.setMode("video");
    first.promptBar.setVideoSettings({ modelId: "veo-3.1-fast", duration: 6, sound: false }, studio);
    const saved = JSON.parse(localStorage.getItem("yk-prompt-draft:anna")!);
    const second = await storeWithDraft(saved);
    second.promptBar.setCatalog(studio);
    expect(second.promptBar.get()).toMatchObject({ mode: "video", video: { modelId: "veo-3.1-fast", duration: 6, sound: false } });
  });

  it("смена модели приводит выбор к допустимому: Veo — длительность 4/6/8, Wan — свои разрешения", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setVideoSettings({ duration: 5 }, studio);
    promptBar.setVideoSettings({ modelId: "veo-3.1-fast" }, studio);
    const veo = videoModelById("veo-3.1-fast")!;
    expect(veo.duration).toHaveProperty("values");
    expect((veo.duration as { values: number[] }).values).toContain(promptBar.get().video.duration);
    expect(promptBar.get().video.duration).toBe(4);

    promptBar.setVideoSettings({ resolution: "4K" }, studio);
    promptBar.setVideoSettings({ modelId: "minimax-h3-max" }, studio);
    const minimax = videoModelById("minimax-h3-max")!;
    expect(minimax.resolutions.map((r) => r.id)).toContain(promptBar.get().video.resolution);
    const aspects = minimax.resolutions.find((r) => r.id === promptBar.get().video.resolution)!.sizes.map((s) => s.aspect);
    expect(aspects).toContain(promptBar.get().video.aspect);
  });

  it("референс-видео ставит длительность по своей длине; человек может её поменять", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.setVideoSettings({ modelId: "flux-3-video", duration: 5 }, studio);
    promptBar.addReference({ ...ref(4), kind: "video", width: 1280, height: 720, durationMs: 11_600, bytes: 1_000_000 });
    expect(promptBar.get().video.duration).toBe(12);
    promptBar.setVideoSettings({ duration: 7 }, studio);
    expect(promptBar.get().video.duration).toBe(7);
    promptBar.addReference(ref(5));
    expect(promptBar.get().video.duration).toBe(7);
  });

  it("ролик для правки ставит пропорции как у себя; человек может их поменять; второй ролик их не трогает", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.setVideoSettings({ modelId: "flux-3-video", resolution: "720p", aspect: "16:9" }, studio);
    promptBar.addReference({ ...ref(4), kind: "video", width: 720, height: 1280, durationMs: 6_000, bytes: 1_000_000 });
    expect(promptBar.get().video).toMatchObject({ aspect: "9:16", duration: 6 });
    promptBar.setVideoSettings({ aspect: "1:1" }, studio);
    expect(promptBar.get().video.aspect).toBe("1:1");
    promptBar.addReference({ ...ref(5), kind: "video", width: 1920, height: 1080, durationMs: 3_000, bytes: 1_000_000 });
    expect(promptBar.get().video.aspect).toBe("1:1");
  });

  it("у модели без роликов-референсов пропорции от видео не меняются", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.setVideoSettings({ modelId: "veo-3.1-fast", aspect: "16:9" }, studio);
    promptBar.addReference({ ...ref(4), kind: "video", width: 720, height: 1280, durationMs: 4_000, bytes: 1_000_000 });
    expect(promptBar.get().video.aspect).toBe("16:9");
  });

  it("у модели без роликов-референсов длительность от видео не меняется", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.setVideoSettings({ modelId: "veo-3.1-fast", duration: 6 }, studio);
    promptBar.addReference({ ...ref(4), kind: "video", width: 1280, height: 720, durationMs: 4_000, bytes: 1_000_000 });
    expect(promptBar.get().video.duration).toBe(6);
  });

  it("число вариантов — от 1 до 4", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setVideoSettings({ count: 9 }, studio);
    expect(promptBar.get().video.count).toBe(4);
    promptBar.setVideoSettings({ count: 0 }, studio);
    expect(promptBar.get().video.count).toBe(1);
  });

  it("убранная из каталога видеомодель — первая модель каталога", async () => {
    const { promptBar } = await storeWithDraft({ prompt: "", mode: "video", video: { modelId: "retired-video", duration: 99, resolution: "8K", aspect: "7:1", count: 9 } });
    promptBar.setCatalog(studio);
    expect(promptBar.get().video.modelId).toBe(videoCatalog[0]!.id);
    expect(promptBar.get().video.count).toBeLessThanOrEqual(4);
  });

  it("setFrame / clearFrame: кадры только у видео, картинки их не видят", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.setFrame("first", frame);
    promptBar.setFrame("last", { ...frame, id: "00000000-0000-4000-8000-0000000000f2" });
    expect(promptBar.get().video.frames.first?.id).toBe(frame.id);
    expect(promptBar.get().video.frames.last?.id).toBe("00000000-0000-4000-8000-0000000000f2");
    promptBar.clearFrame("first");
    expect(promptBar.get().video.frames.first).toBeUndefined();
    expect(promptBar.get().video.frames.last).toBeDefined();
    promptBar.setMode("image");
    expect(promptBar.get().references).toEqual([]);
  });

  it("«Повторить» видео включает режим «Видео», ставит параметры, кадры и референсы", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    const generation: Pick<GenerationDetails, "prompt" | "modelId" | "params" | "count" | "references" | "frames"> = {
      prompt: "волна",
      modelId: "kling-3.0-pro",
      params: { kind: "video", mode: "first-last-frames", duration: 10, resolution: "1080p", aspect: "16:9", sound: "off" },
      count: 2,
      references: [],
      frames: {
        first: { id: frame.id, kind: "image", thumbUrl: null, source: "result", width: 1920, height: 1080, durationMs: null, bytes: null },
        last: { id: "00000000-0000-4000-8000-0000000000f2", kind: "image", thumbUrl: null, source: "video_frame", width: 1920, height: 1080, durationMs: null, bytes: null },
      },
    };
    promptBar.fillFrom(generation);
    const state = promptBar.get();
    expect(state).toMatchObject({ mode: "video", prompt: "волна" });
    expect(state.video).toMatchObject({ modelId: "kling-3.0-pro", duration: 10, resolution: "1080p", aspect: "16:9", sound: false, count: 2 });
    expect(state.video.frames.first?.id).toBe(frame.id);
    expect(state.video.frames.last?.id).toBe("00000000-0000-4000-8000-0000000000f2");
  });

  it("«Повторить» картинку из режима видео возвращает режим картинок", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(studio);
    promptBar.setMode("video");
    promptBar.fillFrom({
      prompt: "кот",
      modelId: "ideogram-4.5",
      params: { quality: "high", resolution: "2K", aspect: "16:9" },
      count: 2,
      references: [],
    });
    expect(promptBar.get()).toMatchObject({ mode: "image", prompt: "кот", modelId: "ideogram-4.5" });
  });
});

describe("ссылки на референсы при «Повторить»", () => {
  it("«@Image_N» из сохранённого промпта становится ссылкой на N-й референс той генерации", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    const ref = (id: string) => ({ id, kind: "image" as const, thumbUrl: null, source: "upload" as const, width: 1, height: 1, durationMs: null, bytes: null });
    const a = ref("11111111-1111-4111-8111-111111111111");
    const b = ref("22222222-2222-4222-8222-222222222222");
    promptBar.fillFrom({
      prompt: "@Image_2 в стиле @Image_1",
      modelId: "nano-banana-pro",
      params: { resolution: "1K", aspect: "1:1", width: 1, height: 1 },
      count: 1,
      references: [a, b],
    });
    expect(promptBar.get().prompt).toBe(`${draftMention("image", b.id)} в стиле ${draftMention("image", a.id)}`);
  });

  it("цена картинки считается по тексту «@Image_N», а не по черновику с id", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft(null);
    promptBar.setCatalog(catalog);
    const a = { id: "11111111-1111-4111-8111-111111111111", thumbUrl: null, source: "upload" as const };
    promptBar.addReference(a);
    const withMention = priceTotalOf({ ...promptBar.get(), prompt: `${draftMention("image", a.id)} `.repeat(200) }, catalog);
    const asText = priceTotalOf({ ...promptBar.get(), prompt: "@Image_1 ".repeat(200) }, catalog);
    expect(withMention).toBe(asText);
    // Модель получает ссылку словами — цена по ним.
    expect(asText).toBe(priceTotalOf({ ...promptBar.get(), prompt: "reference image 1 ".repeat(200) }, catalog));
  });
});

describe("причина неактивной «Создать»", () => {
  it("лишние референсы — причина на кнопке и красным текстом, как у других помех; кредиты — со ссылкой", async () => {
    const { runBlockerOf } = await import("@/features/prompt-bar/launch");
    const clear = { settingsMessage: null, mentionIssue: null, referencesBlocked: false, enough: true, creditsText: "Не хватает кредитов", promptMissing: false, uploading: null };
    expect(runBlockerOf(clear)).toBeNull();
    expect(runBlockerOf({ ...clear, referencesBlocked: true })).toMatchObject({ reason: "references", shown: true, text: expect.stringContaining("референс") });
    expect(runBlockerOf({ ...clear, referencesBlocked: true, enough: false })).toMatchObject({ reason: "references" });
    expect(runBlockerOf({ ...clear, enough: false })).toEqual({ reason: "credits", shown: true, text: "Не хватает кредитов" });
    expect(runBlockerOf({ ...clear, promptMissing: true })).toMatchObject({ reason: "prompt", shown: false });
    expect(runBlockerOf({ ...clear, uploading: "Загружаем…" })).toEqual({ reason: "uploading", shown: false, text: "Загружаем…" });
  });
});

describe("убрали референс и добавили другой — плашки переходят на новый", () => {
  const ref = (n: number) => ({ id: `00000000-0000-4000-8000-00000000002${n}`, thumbUrl: null, source: "upload" as const });

  it("в режиме картинок; в «Видео» ролик не занимает плашку картинки, а кадр не трогает плашки", async () => {
    const { promptBar } = await storeWithDraft(null);
    promptBar.addReference(ref(1));
    promptBar.addReference(ref(2));
    promptBar.setPrompt(`${draftMention("image", ref(1).id)} на фоне ${draftMention("image", ref(2).id)}`);
    promptBar.removeReference(ref(1).id);
    promptBar.removeReference(ref(2).id);
    promptBar.addReference(ref(3));
    expect(promptBar.get().prompt).toBe(`${draftMention("image", ref(3).id)} на фоне ${draftMention("image", ref(2).id)}`);

    promptBar.setMode("video");
    promptBar.setFrame("first", ref(5));
    promptBar.addReference({ ...ref(6), kind: "video" });
    expect(promptBar.get().prompt).toBe(`${draftMention("image", ref(3).id)} на фоне ${draftMention("image", ref(2).id)}`);
    promptBar.addReference(ref(4));
    expect(promptBar.get().prompt).toBe(`${draftMention("image", ref(3).id)} на фоне ${draftMention("image", ref(4).id)}`);
  });
});
