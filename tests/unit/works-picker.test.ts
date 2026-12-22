import { describe, expect, it } from "vitest";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";
import { dayLabel, groupByDay, pickBlock, togglePick, type WorkPick } from "@/features/references/works";

// Окно «Из моих работ»: группы по дням и выбор нескольких работ с лимитами модели.

const now = new Date(2026, 9, 31, 15, 0);
const at = (day: number, hour = 12) => new Date(2026, 9, day, hour).toISOString();

describe("день работы", () => {
  it("сегодня, вчера, дальше — число и месяц; прошлый год — с годом", () => {
    expect(dayLabel(at(31, 0), now)).toBe("Сегодня");
    expect(dayLabel(at(30, 23), now)).toBe("Вчера");
    expect(dayLabel(at(29), now)).toBe("29 октября");
    expect(dayLabel(new Date(2025, 11, 31, 12).toISOString(), now)).toBe("31 декабря 2025");
  });

  it("группы идут в порядке ленты, одна группа на день", () => {
    const items = [{ id: "a", createdAt: at(31) }, { id: "b", createdAt: at(31, 9) }, { id: "c", createdAt: at(30) }, { id: "d", createdAt: at(28) }];
    expect(groupByDay(items, now).map((group) => [group.label, group.items.map((item) => item.id)])).toEqual([
      ["Сегодня", ["a", "b"]],
      ["Вчера", ["c"]],
      ["28 октября", ["d"]],
    ]);
  });
});

describe("выбор работ", () => {
  const image = (id: string): WorkPick => ({ id, kind: "image" });
  const video = (id: string): WorkPick => ({ id, kind: "video" });
  const slots = { image: 2, video: 1 };

  it("отметка встаёт в конец, повторное нажатие снимает; номера — порядок выбора", () => {
    const one = togglePick([], image("a"));
    const two = togglePick(one, video("v"));
    expect(two.map((p) => p.id)).toEqual(["a", "v"]);
    expect(togglePick(two, image("a")).map((p) => p.id)).toEqual(["v"]);
  });

  it("сверх лимита модели отметить нельзя — с причиной; картинки и ролики считаются отдельно", () => {
    const picked = [image("a"), image("b")];
    expect(pickBlock(image("c"), picked, slots, null)).toBe("Картинок больше не влезет");
    expect(pickBlock(video("v"), picked, slots, null)).toBeNull();
    expect(pickBlock(video("w"), [...picked, video("v")], slots, null)).toBe("Роликов больше не влезет");
    // Уже отмеченное всегда можно снять.
    expect(pickBlock(image("a"), picked, slots, null)).toBeNull();
  });

  it("видео нельзя, когда режим или модель их не берёт: причина та, что передали", () => {
    const reason = "Видео в референсы — только в режиме «Видео»";
    expect(pickBlock(video("v"), [], { image: 4, video: 0 }, reason)).toBe(reason);
    expect(pickBlock(image("a"), [], { image: 4, video: 0 }, reason)).toBeNull();
  });

  it("аудио: своё место и свой счёт; не берётся — причина модели, без поля — «только в режиме «Видео»»", () => {
    const audio = (id: string): WorkPick => ({ id, kind: "audio" });
    const withAudio = { image: 1, video: 0, audio: 1 };
    expect(pickBlock(audio("s"), [image("a")], withAudio, null, null)).toBeNull();
    expect(pickBlock(audio("t"), [audio("s")], withAudio, null, null)).toBe("Аудио больше не влезет");
    expect(pickBlock(audio("s"), [], withAudio, null, "Kling не берёт аудио")).toBe("Kling не берёт аудио");
    expect(pickBlock(audio("s"), [], { image: 4, video: 0 }, null)).toBe("Аудио — только в режиме «Видео»");
  });

  it("просроченное видео нельзя выбрать в референсы", () => {
    expect(pickBlock({ id: "v", kind: "video", fileExpired: true }, [], slots, null)).toBe(VIDEO_EXPIRED_MESSAGE);
  });
});
