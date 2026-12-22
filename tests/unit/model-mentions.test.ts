import { describe, expect, it } from "vitest";
import { MODELS } from "@shared/catalog";
import { videoCatalog } from "@shared/video-models";
import { MENTION_FORMS, MODEL_PROMPT_LIMITS, modelPromptIssue, promptForModel } from "@shared/model-mentions";

// «@Image_N» и «@Video_N» из промпта переводятся в ту форму, которую понимает модель (документация Runware по
// каждой модели). У картинок и роликов свой счёт — как и у моделей.

describe("перевод ссылок для моделей картинок", () => {
  it.each(MODELS.map((model) => model.id).filter((id) => !id.startsWith("ideogram") && id !== "flux-3-image"))("%s: «reference image N»", (modelId) => {
    expect(promptForModel(modelId, "@Image_2 в стиле @Image_1.", { frames: 0, images: 2, videos: 0 })).toBe(
      "reference image 2 в стиле reference image 1.",
    );
  });

  it("Ideogram: порядковые «the first image» / «the second image»", () => {
    expect(promptForModel("ideogram-4.6", "@Image_1 в стиле @Image_2", { frames: 0, images: 2, videos: 0 })).toBe(
      "the first image в стиле the second image",
    );
  });

  it("FLUX 3 Image: «image N» строчными", () => {
    expect(promptForModel("flux-3-image", "@Image_2 в стиле @Image_1.", { frames: 0, images: 2, videos: 0 })).toBe(
      "image 2 в стиле image 1.",
    );
  });
});

describe("перевод ссылок для моделей видео", () => {
  const mixed = { frames: 0, images: 2, videos: 1 };
  const prompt = "@Image_2 танцует как в @Video_1, фон из @Image_1";

  it("Seedance 2.5 — метки @ImageN и @VideoN", () => {
    expect(promptForModel("seedance-2.5", prompt, mixed)).toBe("@Image2 танцует как в @Video1, фон из @Image1");
  });

  it("Kling 4.0 — <<<image_N>>> и <<<video_N>>>, кадры считаются перед референсами", () => {
    expect(promptForModel("kling-4.0", prompt, mixed)).toBe("<<<image_2>>> танцует как в <<<video_1>>>, фон из <<<image_1>>>");
    expect(promptForModel("kling-4.0", "@Image_1 и @Video_1", { frames: 2, images: 1, videos: 1 })).toBe("<<<image_3>>> и <<<video_1>>>");
  });

  it.each(["happywan", "wan-2.6", "minimax-h3", "seedance-2.0", "seedance-2.0-fast", "seedance-2.0-mini"])("%s — Image N и Video N", (modelId) => {
    expect(promptForModel(modelId, prompt, mixed)).toBe("Image 2 танцует как в Video 1, фон из Image 1");
  });

  it("FLUX 3 Video — «image N» и «video N» строчными", () => {
    expect(promptForModel("flux-3-video", prompt, mixed)).toBe("image 2 танцует как в video 1, фон из image 1");
  });

  it("FLUX 3 Video — «@Audio_N» становится «audio N», свой счёт", () => {
    expect(promptForModel("flux-3-video", "@Image_1 говорит голосом @Audio_1 под @Audio_2", { frames: 0, images: 1, videos: 0, audios: 2 })).toBe(
      "image 1 говорит голосом audio 1 под audio 2",
    );
  });

  it("ссылка на аудио без аудио в запуске остаётся текстом", () => {
    expect(promptForModel("flux-3-video", "голос @Audio_1", mixed)).toBe("голос @Audio_1");
  });

  it("FLUX 3 Video: лимит 32 000 символов", () => {
    expect(modelPromptIssue("flux-3-video", "a".repeat(32_000))).toBeNull();
    expect(modelPromptIssue("flux-3-video", "a".repeat(32_001))).not.toBeNull();
  });

  it.each(["gemini-omni-flash-1.1", "veo-3.1-fast", "kling-3.0-pro"])("%s — простыми словами", (modelId) => {
    expect(promptForModel(modelId, prompt, mixed)).toBe("reference image 2 танцует как в reference video 1, фон из reference image 1");
  });

  it("Nano Banana 3: простыми словами «reference image N»; сама модель берёт 45000 знаков, но наш общий предел 32000 строже", () => {
    expect(promptForModel("nano-banana-3", "кот как @Image_1", { frames: 0, images: 1, videos: 0 })).toBe("кот как reference image 1");
    expect(MODEL_PROMPT_LIMITS["nano-banana-3"]).toBe(45_000);
    expect(modelPromptIssue("nano-banana-3", "a".repeat(32_000))).toBeNull();
    expect(modelPromptIssue("nano-banana-3", "a".repeat(32_001))).toMatch(/32000/);
  });

  it("у каждой модели каталога с референсами есть строка в таблице", () => {
    const withReferences = [...MODELS.map((model) => model.id), ...videoCatalog.filter((model) => model.limits.references > 0).map((model) => model.id)];
    expect(withReferences.filter((id) => !(id in MENTION_FORMS))).toEqual([]);
  });
});

describe("ссылка без своего референса", () => {
  it("остаётся текстом как написана: «@video_1» у картинки — скорее ник", () => {
    expect(promptForModel("nano-banana-2.1", "ник @video_1, кот как @Image_1", { frames: 0, images: 1, videos: 0 })).toBe(
      "ник @video_1, кот как reference image 1",
    );
  });
});

describe("промпт без ссылок", () => {
  it("уходит как есть", () => {
    expect(promptForModel("seedance-2.5", "кот @ дом, почта a@Image_1.ru", { frames: 0, images: 1, videos: 0 })).toBe("кот @ дом, почта a@Image_1.ru");
  });
});

describe("длина промпта для модели", () => {
  it("в пределах лимита — уходит, длиннее — понятная причина", () => {
    expect(modelPromptIssue("kling-3.0-pro", "a".repeat(2500))).toBeNull();
    expect(modelPromptIssue("kling-3.0-pro", "a".repeat(2501))).toMatch(/около 2500 символов, а здесь 2501/);
  });

  it("ссылки удлиняют промпт: лимит проверяется после перевода", () => {
    const prompt = `${"a".repeat(2490)} @Image_1`;
    expect(prompt.length).toBeLessThanOrEqual(2500);
    expect(modelPromptIssue("kling-3.0-pro", promptForModel("kling-3.0-pro", prompt, { frames: 0, images: 1, videos: 0 }))).not.toBeNull();
  });

  it("Kling 4.0: кириллица считается дороже", () => {
    expect(modelPromptIssue("kling-4.0", "a".repeat(26_000))).toBeNull();
    expect(modelPromptIssue("kling-4.0", "я".repeat(11_000))).toBeNull();
    expect(modelPromptIssue("kling-4.0", "я".repeat(11_001))).not.toBeNull();
  });
});
