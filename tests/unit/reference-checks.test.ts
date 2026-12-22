import { describe, expect, it } from "vitest";
import { MODELS } from "@shared/catalog";
import { AUDIO_REFERENCE_LIMITS, referenceTooSmall } from "@shared/limits";
import { videoModelById } from "@shared/video-models";
import { checkFrame, checkReferenceFile, frameSlotProblem, referenceFileTypes, referenceLimit, storedSize } from "@/features/references/checks";

const MB = 1024 * 1024;
const nano = MODELS.find((m) => m.id === "nano-banana")!;
const flare = MODELS.find((m) => m.id === "gpt-image-2.5-flare")!;

describe("проверка файла до отправки", () => {
  it.each(["image/jpeg", "image/png", "image/webp", "image/avif"])("%s до 20 МБ подходит", (type) => {
    expect(checkReferenceFile({ name: "a", type, size: 20 * MB })).toEqual({ ok: true });
  });

  it("больше 20 МБ — too_large с понятным текстом", () => {
    const check = checkReferenceFile({ name: "big.png", type: "image/png", size: 30 * MB });
    expect(check).toMatchObject({ ok: false, code: "too_large" });
    expect(check.ok === false && check.message).toMatch(/20 МБ/);
  });

  it("GIF и не картинки — unsupported_type со списком форматов", () => {
    for (const file of [
      { name: "cat.gif", type: "image/gif", size: 1000 },
      { name: "doc.pdf", type: "application/pdf", size: 1000 },
    ]) {
      const check = checkReferenceFile(file);
      expect(check).toMatchObject({ ok: false, code: "unsupported_type" });
      expect(check.ok === false && check.message).toMatch(/JPEG, PNG, WEBP или AVIF/);
    }
  });

  it("браузер не назвал тип — решает расширение", () => {
    expect(checkReferenceFile({ name: "photo.AVIF", type: "", size: 1000 })).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "anim.gif", type: "", size: 1000 })).toMatchObject({ code: "unsupported_type" });
  });

  it("тип «неизвестные данные» (так отдают файлы телефон и облачные диски) — тоже решает расширение", () => {
    expect(checkReferenceFile({ name: "photo.jpg", type: "application/octet-stream", size: 1000 })).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "clip.mov", type: "application/octet-stream", size: 1000 }, { videos: true })).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "doc.pdf", type: "application/octet-stream", size: 1000 })).toMatchObject({ code: "unsupported_type" });
  });
});

describe("аудиофайл до отправки: те же форматы, что берёт сервер", () => {
  const audio = { videos: true, audioBlock: null };

  it.each([...AUDIO_REFERENCE_LIMITS.types])("тип %s, который берёт сервер, берёт и панель", (type) => {
    expect(checkReferenceFile({ name: "voice", type, size: MB }, audio)).toEqual({ ok: true });
  });

  it.each(["voice.mp3", "voice.wav", "voice.m4a", "voice.aac", "voice.ogg", "voice.oga"])("%s без типа от браузера — по расширению", (name) => {
    expect(checkReferenceFile({ name, type: "", size: MB }, audio)).toEqual({ ok: true });
    expect(checkReferenceFile({ name, type: "application/octet-stream", size: MB }, audio)).toEqual({ ok: true });
  });

  it("выбор файла предлагает все эти расширения, а не только MP3, WAV и M4A", () => {
    const accept = referenceFileTypes(audio).split(",");
    for (const ext of [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga"]) expect(accept).toContain(ext);
    for (const type of AUDIO_REFERENCE_LIMITS.types) expect(accept).toContain(type);
  });

  it("тип с параметрами и заглавными (запись из браузера: audio/webm;codecs=opus) — всё равно аудио", () => {
    expect(checkReferenceFile({ name: "rec.webm", type: "audio/webm;codecs=opus", size: MB }, audio)).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "VOICE.MP3", type: "Audio/MPEG", size: MB }, audio)).toEqual({ ok: true });
  });

  it("неподходящий формат звука называет все форматы звука", () => {
    const check = checkReferenceFile({ name: "voice.flac", type: "audio/flac", size: MB }, audio);
    expect(check).toMatchObject({ ok: false, code: "unsupported_type" });
    expect(check.ok ? "" : check.message).toMatch(/MP3, WAV, M4A, AAC или OGG/);
  });
});

describe("видеофайл до отправки", () => {
  it.each(["video/mp4", "video/quicktime", "video/webm"])("%s до 100 МБ подходит в режиме «Видео»", (type) => {
    expect(checkReferenceFile({ name: "clip", type, size: 100 * MB }, { videos: true })).toEqual({ ok: true });
  });

  it("больше 100 МБ — too_large", () => {
    const check = checkReferenceFile({ name: "clip.mp4", type: "video/mp4", size: 101 * MB }, { videos: true });
    expect(check).toMatchObject({ ok: false, code: "too_large" });
    expect(check.ok === false && check.message).toMatch(/100 МБ/);
  });

  it("в режиме «Изображение» видео не принимается — с объяснением", () => {
    expect(checkReferenceFile({ name: "clip.mp4", type: "video/mp4", size: MB })).toEqual({
      ok: false,
      code: "video_not_allowed",
      message: "Видео в референсы — только в режиме «Видео»",
    });
  });

  it("тип по расширению: .mov и .mp4", () => {
    expect(checkReferenceFile({ name: "a.MOV", type: "", size: MB }, { videos: true })).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "a.mp4", type: "", size: MB })).toMatchObject({ code: "video_not_allowed" });
  });

  it("в режиме «Видео» неподходящий формат называет и видео", () => {
    const check = checkReferenceFile({ name: "a.avi", type: "video/x-msvideo", size: MB }, { videos: true });
    expect(check.ok === false && check.message).toMatch(/MP4, MOV или WEBM/);
  });
});

describe("лимит референсов модели", () => {
  it("в пределах лимита — без предупреждения", () => {
    expect(referenceLimit(nano, 5)).toEqual({ max: 5, excess: 0, message: null });
    expect(referenceLimit(flare, 10)).toMatchObject({ max: 10, excess: 0, message: null });
  });

  it("больше лимита — сколько лишних и «не больше N»", () => {
    const limit = referenceLimit(nano, 6);
    expect(limit).toMatchObject({ max: 5, excess: 1 });
    expect(limit.message).toContain(nano.name);
    expect(limit.message).toContain("не больше 5");
  });

  it("модель без референсов — говорит, что не принимает их", () => {
    const none = { name: "Без референсов", maxReferences: 0 };
    expect(referenceLimit(none, 0).message).toBeNull();
    const limit = referenceLimit(none, 2);
    expect(limit).toMatchObject({ max: 0, excess: 2 });
    expect(limit.message).toMatch(/не принимает референсы/);
  });

  it("формат с референсами (SVG у Nano Banana 3) — обычный лимит модели, а не «без референсов»", () => {
    const message = referenceLimit({ name: "Nano Banana 3", maxReferences: 14 }, 15, "SVG").message;
    expect(message).toBe("Nano Banana 3: не больше 14 референсов. Уберите лишние: 1");
  });

  it("формат SVG или GIF — советует убрать референсы или вернуть формат «Картинка», а не другую модель", () => {
    const message = referenceLimit({ name: "GPT Image 2.6", maxReferences: 0 }, 1, "SVG").message;
    expect(message).toMatch(/SVG рисуется без референсов/);
    expect(message).toMatch(/формат «Картинка»/);
    expect(message).not.toMatch(/модель/);
  });
});

describe("проверка кадра по лимитам модели", () => {
  // Kling 3.0 Pro: короткая сторона от 300 px, пропорции от 0,4 до 2,5, вес не ограничен.
  const kling = videoModelById("kling-3.0-pro")!;
  // MiniMax: от 256 px, длинная сторона до 5760 px, вес до 30 МБ.
  const minimax = videoModelById("minimax-h3")!;
  // Veo: без ограничений на картинку.
  const veo = videoModelById("veo-3.1-fast")!;

  it("подходящий кадр проходит", () => {
    expect(checkFrame(kling, { width: 1920, height: 1080 })).toEqual({ ok: true });
    expect(checkFrame(minimax, { width: 1024, height: 1024, bytes: 5 * MB })).toEqual({ ok: true });
  });

  it("кадр на границе проходит", () => {
    expect(checkFrame(kling, { width: 300, height: 300 })).toEqual({ ok: true });
    expect(checkFrame(kling, { width: 750, height: 300 })).toEqual({ ok: true });
    expect(checkFrame(kling, { width: 300, height: 750 })).toEqual({ ok: true });
  });

  it("мала короткая сторона — правило min_side, в тексте модель и сколько нужно", () => {
    const check = checkFrame(kling, { width: 200, height: 200 });
    expect(check).toMatchObject({ ok: false, rule: "min_side" });
    expect(check.ok === false && check.message).toContain(kling.name);
    expect(check.ok === false && check.message).toMatch(/маленький/);
    expect(check.ok === false && check.message).toContain("300");
  });

  it("общий минимум 128 px действует и у модели без своего минимума", () => {
    const loose = { name: "Модель", limits: { ...kling.limits, image: { minSide: 0 } } };
    const check = checkFrame(loose, { width: 100, height: 500 });
    expect(check).toMatchObject({ ok: false, rule: "min_side" });
    expect(check.ok === false && check.message).toContain("128");
    expect(checkFrame(loose, { width: 128, height: 500 })).toEqual({ ok: true });
  });

  it("слишком вытянутый в обе стороны — правило ratio, в тексте допустимые пропорции", () => {
    for (const size of [
      { width: 1600, height: 400 },
      { width: 400, height: 1600 },
    ]) {
      const check = checkFrame(kling, size);
      expect(check).toMatchObject({ ok: false, rule: "ratio" });
      expect(check.ok === false && check.message).toMatch(/вытянутый/);
      expect(check.ok === false && check.message).toContain("2,5");
    }
  });

  it("слишком большая сторона и слишком тяжёлый файл — правило too_large", () => {
    const side = checkFrame(minimax, { width: 6000, height: 4000 });
    expect(side).toMatchObject({ ok: false, rule: "too_large" });
    expect(side.ok === false && side.message).toContain("5760");

    const weight = checkFrame(minimax, { width: 1000, height: 1000, bytes: 31 * MB });
    expect(weight).toMatchObject({ ok: false, rule: "too_large" });
    expect(weight.ok === false && weight.message).toMatch(/30 МБ/);
  });

  it("у модели без ограничений проходит любой кадр от 128 px; вес без указания не проверяется", () => {
    expect(checkFrame(veo, { width: 128, height: 4000 })).toEqual({ ok: true });
    expect(checkFrame(minimax, { width: 1000, height: 1000 })).toEqual({ ok: true });
  });
});

describe("места кадров модели", () => {
  const kling = videoModelById("kling-3.0-pro")!;

  it("Kling 3.0 Pro принимает первый и последний кадр", () => {
    expect(frameSlotProblem(kling, "first")).toBeNull();
    expect(frameSlotProblem(kling, "last")).toBeNull();
  });

  it("модель с одним кадром не принимает последний, без кадров — никакой; текст называет модель", () => {
    const oneFrame = { name: "Один кадр", limits: { ...kling.limits, frames: 1 } };
    expect(frameSlotProblem(oneFrame, "first")).toBeNull();
    expect(frameSlotProblem(oneFrame, "last")).toBe("У Один кадр нет последнего кадра");
    const none = { name: "Без кадров", limits: { ...kling.limits, frames: 0 } };
    expect(frameSlotProblem(none, "first")).toBe("У Без кадров нет кадров");
    expect(frameSlotProblem(none, "last")).toBe("У Без кадров нет кадров");
  });
});

describe("размер картинки после загрузки", () => {
  it("длинная сторона больше 2048 ужимается с теми же пропорциями, меньшая не растягивается", () => {
    expect(storedSize({ width: 4096, height: 2048 })).toEqual({ width: 2048, height: 1024 });
    expect(storedSize({ width: 1000, height: 3000 })).toEqual({ width: 683, height: 2048 });
    expect(storedSize({ width: 640, height: 360 })).toEqual({ width: 640, height: 360 });
  });
});

describe("общий минимум картинки-входа", () => {
  it("меньше 128 px по короткой стороне — текст с размером и минимумом", () => {
    expect(referenceTooSmall({ width: 1000, height: 90 })).toMatch(/слишком маленькая.*90 px.*128 px/);
  });

  it("ровно 128 подходит; неизвестный размер не проверяется", () => {
    expect(referenceTooSmall({ width: 128, height: 128 })).toBeNull();
    expect(referenceTooSmall({ width: 0, height: 0 })).toBeNull();
  });
});

describe("аудио в референсы", () => {
  const voice = { name: "voice.m4a", type: "", size: MB };

  it("в режиме «Изображение» — отказ «только в режиме «Видео»»", () => {
    expect(checkReferenceFile(voice)).toEqual({ ok: false, code: "audio_not_allowed", message: "Аудио — только в режиме «Видео»" });
  });

  it("модель видео без звука — причина от модели, со звуком — подходит", () => {
    expect(checkReferenceFile(voice, { videos: true, audioBlock: "Kling не берёт аудио" })).toMatchObject({ message: "Kling не берёт аудио" });
    expect(checkReferenceFile(voice, { videos: true, audioBlock: null })).toEqual({ ok: true });
    expect(checkReferenceFile({ name: "track.mp3", type: "audio/mpeg", size: MB }, { videos: false, audioBlock: null })).toEqual({ ok: true });
  });

  it("больше 20 МБ и незнакомый формат — понятные слова", () => {
    expect(checkReferenceFile({ name: "long.wav", type: "audio/wav", size: 21 * MB }, { videos: true, audioBlock: null })).toMatchObject({ message: "Аудио больше 20 МБ" });
    expect(checkReferenceFile({ name: "a.flac", type: "audio/flac", size: MB }, { videos: true, audioBlock: null })).toMatchObject({ code: "unsupported_type" });
  });

  it("выбор файла предлагает аудио, только когда модель его берёт", () => {
    expect(referenceFileTypes({ videos: true, audioBlock: null })).toContain(".m4a");
    expect(referenceFileTypes({ videos: true, audioBlock: "нет" })).not.toContain("audio/");
    expect(referenceFileTypes({ videos: false })).not.toContain("audio/");
  });
});
