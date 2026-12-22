import { describe, expect, it } from "vitest";
import { draftMention } from "@shared/prompt-mentions";
import { adoptOrphanMentions, promptTextOf, wirePromptOf } from "@/features/prompt-bar/mentions";

// Панель хранит ссылку на референс по id, а в запуск уходит текст «@Image_N» / «@Video_N» с номером среди того,
// что реально уходит. У картинок и роликов свой счёт.

const ref = (id: string, kind?: "image" | "video" | "audio") => ({ id, thumbUrl: null, source: "upload" as const, ...(kind ? { kind } : {}) });
const a = ref("11111111-1111-4111-8111-111111111111");
const b = ref("22222222-2222-4222-8222-222222222222", "image");
const c = ref("33333333-3333-4333-8333-333333333333");
const clip = ref("44444444-4444-4444-8444-444444444444", "video");
const voice = ref("55555555-5555-4555-8555-555555555555", "audio");

describe("текст промпта из черновика", () => {
  it("номер — порядок референса своего вида в панели; убранный — «@Image_?»", () => {
    const draft = `${draftMention("image", b.id)}, ${draftMention("video", clip.id)} и ${draftMention("image", c.id)}`;
    expect(promptTextOf(draft, { references: [a, clip, b] })).toBe("@Image_2, @Video_1 и @Image_?");
  });

  it("у аудио свой счёт: «@Audio_1» рядом с картинками", () => {
    const draft = `${draftMention("image", a.id)} говорит голосом ${draftMention("audio", voice.id)}`;
    expect(promptTextOf(draft, { references: [voice, a] })).toBe("@Image_1 говорит голосом @Audio_1");
  });
});

describe("промпт для запуска", () => {
  it("номера пересчитаны под референсы, которые уходят", () => {
    expect(wirePromptOf(`${draftMention("image", c.id)} на фоне ${draftMention("image", a.id)}`, { references: [a, b, c] }, [a.id, c.id])).toEqual({
      ok: true,
      prompt: "@Image_2 на фоне @Image_1",
    });
  });

  it("ссылка на убранный референс не пускает запуск", () => {
    expect(wirePromptOf(`кот ${draftMention("image", c.id)}`, { references: [a] }, [a.id])).toEqual({
      ok: false,
      message: "В промпте ссылка на убранный референс — нажмите на неё и выберите другой",
    });
  });

  it("ссылка на референс, который модель не возьмёт, не пускает запуск", () => {
    expect(wirePromptOf(`кот ${draftMention("image", b.id)}`, { references: [a, b] }, [a.id])).toEqual({
      ok: false,
      message: "@Image_2 не уйдёт в модель — уберите ссылку или выберите другую модель",
    });
  });

  it("набранное руками «@Image_5» без референса не пускает запуск", () => {
    expect(wirePromptOf("кот @Image_5", { references: [a] }, [a.id])).toEqual({ ok: false, message: "@Image_5: такого референса нет" });
  });

  it("без ссылок — как есть", () => {
    expect(wirePromptOf("кот @ дом", { references: [] }, [])).toEqual({ ok: true, prompt: "кот @ дом" });
  });

  it("в режиме картинок «@video_1» — просто текст, запуск не держит", () => {
    expect(wirePromptOf("ник @video_1", { references: [a] }, [a.id], ["image"])).toEqual({ ok: true, prompt: "ник @video_1" });
  });

  it("плашка на референс другого режима не держит запуск и не уходит в модель", () => {
    const draft = `Груша как ${draftMention("image", b.id)} на фоне ${draftMention("image", a.id)}`;
    expect(wirePromptOf(draft, { references: [a], otherReferences: [b] }, [a.id])).toEqual({ ok: true, prompt: "Груша как на фоне @Image_1" });
    expect(promptTextOf(`${draftMention("image", b.id)} летит`, { references: [], otherReferences: [b] })).toBe("летит");
  });

  it("убранный из обоих режимов — по-прежнему держит запуск", () => {
    expect(wirePromptOf(`кот ${draftMention("image", c.id)}`, { references: [a], otherReferences: [b] }, [a.id])).toMatchObject({ ok: false });
  });
});

describe("плашки на убранный референс переходят на новый", () => {
  const fresh = ref("55555555-5555-4555-8555-555555555555");
  const freshClip = ref("66666666-6666-4666-8666-666666666666", "video");

  it("новая картинка занимает плашки убранной, все её вхождения", () => {
    const draft = `${draftMention("image", c.id)} рядом с ${draftMention("image", a.id)} и снова ${draftMention("image", c.id)}`;
    expect(adoptOrphanMentions(draft, fresh, [a])).toBe(
      `${draftMention("image", fresh.id)} рядом с ${draftMention("image", a.id)} и снова ${draftMention("image", fresh.id)}`,
    );
  });

  it("убранных несколько — новый берёт первый по тексту, следующий новый — следующий", () => {
    const draft = `${draftMention("image", c.id)} и ${draftMention("image", b.id)}`;
    const once = adoptOrphanMentions(draft, fresh, [a]);
    expect(once).toBe(`${draftMention("image", fresh.id)} и ${draftMention("image", b.id)}`);
    expect(adoptOrphanMentions(once, a, [fresh])).toBe(`${draftMention("image", fresh.id)} и ${draftMention("image", a.id)}`);
  });

  it("вид должен совпасть: видео не занимает плашку картинки и наоборот", () => {
    const draft = `${draftMention("image", c.id)} и ${draftMention("video", clip.id)}`;
    expect(adoptOrphanMentions(draft, freshClip, [])).toBe(`${draftMention("image", c.id)} и ${draftMention("video", freshClip.id)}`);
    expect(adoptOrphanMentions(`${draftMention("video", clip.id)}`, fresh, [])).toBe(draftMention("video", clip.id));
  });

  it("плашка на референс другого режима — не убранная: её не трогают", () => {
    const draft = `${draftMention("image", b.id)} летит`;
    expect(adoptOrphanMentions(draft, fresh, [a, b])).toBe(draft);
  });

  it("вернули тот же референс — его плашки оживают сами, чужие убранные не трогаются", () => {
    const draft = `${draftMention("image", c.id)} и ${draftMention("image", b.id)}`;
    expect(adoptOrphanMentions(draft, c, [a])).toBe(draft);
  });
});
