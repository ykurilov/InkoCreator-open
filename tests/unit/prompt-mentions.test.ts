import { describe, expect, it } from "vitest";
import {
  MENTION_NAMES,
  canonicalToDraft,
  draftMention,
  draftToCanonical,
  mentionLabel,
  remapMentions,
  splitDraft,
  splitMentions,
  type MentionRef,
} from "@shared/prompt-mentions";

// Ссылки на референсы в промпте. Текстом — «@Image_1», «@Video_1»: у картинок и роликов свой счёт. Так их пишут
// агент и MCP, видят лента и копирование. В черновике панели ссылка держит id и следует за референсом.

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
const c = "33333333-3333-4333-8333-333333333333";
const v = "44444444-4444-4444-8444-444444444444";
const image = (id: string): MentionRef => ({ id, kind: "image" });
const video = (id: string): MentionRef => ({ id, kind: "video" });

describe("аудио: «@Audio_N», свой счёт", () => {
  const x = "55555555-5555-4555-8555-555555555555";
  const audio = (id: string): MentionRef => ({ id, kind: "audio" });

  it("подпись, разбор и черновик", () => {
    expect(mentionLabel("audio", 1)).toBe("@Audio_1");
    expect(splitMentions("голос @audio_2.")).toEqual([
      { kind: "text", text: "голос " },
      { kind: "mention", of: "audio", number: 2, text: "@audio_2" },
      { kind: "text", text: "." },
    ]);
    const refs = [image(a), audio(x), video(v)];
    const draft = canonicalToDraft("@Image_1 говорит голосом @Audio_1", refs);
    expect(splitDraft(draft)).toEqual([
      { kind: "ref", of: "image", id: a },
      { kind: "text", text: " говорит голосом " },
      { kind: "ref", of: "audio", id: x },
    ]);
    expect(draftToCanonical(draft, refs).prompt).toBe("@Image_1 говорит голосом @Audio_1");
  });

  it("пересчёт под ушедшие: аудио не ушло — ошибка с подписью", () => {
    expect(remapMentions("под @Audio_1", [audio(x)], [x])).toEqual({ ok: true, prompt: "под @Audio_1" });
    expect(remapMentions("под @Audio_1", [audio(x)], [])).toMatchObject({ ok: false, mention: "@Audio_1", of: "audio", reason: "not_sent" });
  });
});

describe("ссылка текстом", () => {
  it("имена заданы в одном месте", () => {
    expect(mentionLabel("image", 2)).toBe(`@${MENTION_NAMES.image}_2`);
    expect(mentionLabel("image", 2)).toBe("@Image_2");
    expect(mentionLabel("video", 1)).toBe("@Video_1");
  });

  it("однозначна: @Image_1 рядом с @Image_10 и с пунктуацией следом", () => {
    expect(splitMentions("@Image_1,@Image_10. и @Video_2!")).toEqual([
      { kind: "mention", of: "image", number: 1, text: "@Image_1" },
      { kind: "text", text: "," },
      { kind: "mention", of: "image", number: 10, text: "@Image_10" },
      { kind: "text", text: ". и " },
      { kind: "mention", of: "video", number: 2, text: "@Video_2" },
      { kind: "text", text: "!" },
    ]);
  });

  it("регистр не важен: так тоже пишут модели; написание сохраняется", () => {
    expect(splitMentions("@image_3")).toEqual([{ kind: "mention", of: "image", number: 3, text: "@image_3" }]);
  });

  it("две ссылки вплотную и ссылка после точки — ссылки", () => {
    expect(splitMentions("@Image_1@Video_2").filter((part) => part.kind === "mention")).toHaveLength(2);
    expect(splitMentions("слово.@Image_1")).toEqual([
      { kind: "text", text: "слово." },
      { kind: "mention", of: "image", number: 1, text: "@Image_1" },
    ]);
  });

  it("не ссылка: без номера, с нулём, внутри слова, почта, буквы сразу за номером", () => {
    for (const text of ["@Image", "@Image_", "@Image_0", "@Image1", "кот@Image_1", "a@Image_1.ru", "a1@Image_1.ru", "a@Image_1@Image_2", "@Image_1st", "@Images_1"]) {
      expect(splitMentions(text)).toEqual([{ kind: "text", text }]);
    }
  });
});

describe("перенумерация под то, что уходит в модель", () => {
  it("номера сдвигаются внутри своего вида, когда референс перед ссылкой не уходит", () => {
    expect(remapMentions("@Image_3 на фоне @Image_1, как в @Video_1", [image(a), image(b), video(v), image(c)], [a, v, c])).toEqual({
      ok: true,
      prompt: "@Image_2 на фоне @Image_1, как в @Video_1",
    });
  });

  it("ссылка на референс, которого нет в запуске", () => {
    expect(remapMentions("кот @Image_3", [image(a), image(b)], [a, b])).toEqual({ ok: false, mention: "@Image_3", of: "image", reason: "unknown", count: 2 });
    expect(remapMentions("кот @Video_1", [image(a)], [a])).toEqual({ ok: false, mention: "@Video_1", of: "video", reason: "unknown", count: 0 });
  });

  it("ссылка на референс, который модель не возьмёт", () => {
    expect(remapMentions("кот @Image_2", [image(a), image(b)], [a])).toEqual({ ok: false, mention: "@Image_2", of: "image", reason: "not_sent", count: 2 });
  });

  it("ссылка на вид, которого в запуске быть не может, — текст как есть", () => {
    expect(remapMentions("ник @video_1 и @Image_1", [image(a)], [a], ["image"])).toEqual({ ok: true, prompt: "ник @video_1 и @Image_1" });
  });

  it("повтор id занимает место в счёте, а в модель уходит один раз", () => {
    expect(remapMentions("@Image_3 и @Image_2", [image(a), image(a), image(b)], [a, b])).toEqual({ ok: true, prompt: "@Image_2 и @Image_1" });
  });

  it("промпт без ссылок не меняется", () => {
    expect(remapMentions("просто кот @ дом", [], [])).toEqual({ ok: true, prompt: "просто кот @ дом" });
  });
});

describe("черновик панели", () => {
  it("ссылка в черновике держит id, текстом — номер среди своего вида в панели", () => {
    const draft = `${draftMention("image", b)} рядом с ${draftMention("image", a)}, движение из ${draftMention("video", v)}`;
    expect(draftToCanonical(draft, [image(a), video(v), image(b)])).toEqual({ prompt: "@Image_2 рядом с @Image_1, движение из @Video_1", missing: [] });
    // Поменяли картинки местами — ссылки следуют за ними.
    expect(draftToCanonical(draft, [image(b), image(a), video(v)]).prompt).toBe("@Image_1 рядом с @Image_2, движение из @Video_1");
  });

  it("убранный референс — пропавшая ссылка своего вида", () => {
    const draft = `${draftMention("image", a)} и ${draftMention("image", c)} и ${draftMention("video", v)}`;
    expect(draftToCanonical(draft, [image(a)])).toEqual({ prompt: "@Image_1 и @Image_? и @Video_?", missing: [c, v] });
  });

  it("части черновика: текст и ссылки по id", () => {
    expect(splitDraft(`кот ${draftMention("video", a)}!`)).toEqual([
      { kind: "text", text: "кот " },
      { kind: "ref", of: "video", id: a },
      { kind: "text", text: "!" },
    ]);
  });

  it("текст, похожий на старую разметку, — просто текст", () => {
    expect(splitDraft(`@[image:${a}]`)).toEqual([{ kind: "text", text: `@[image:${a}]` }]);
  });

  it("из текста в черновик: номер → id своего вида; номера без референса остаются текстом как написаны", () => {
    expect(canonicalToDraft("@image_2 и @Video_1, @image_3", [image(a), video(v), image(b)])).toBe(
      `${draftMention("image", b)} и ${draftMention("video", v)}, @image_3`,
    );
  });

  it("туда и обратно без потерь", () => {
    const text = "@Image_1 стоит, @Image_2 бежит как в @Video_1\nвторая строка";
    const refs = [image(a), video(v), image(b)];
    expect(draftToCanonical(canonicalToDraft(text, refs), refs).prompt).toBe(text);
  });
});
