import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { AdminModelsDto, AdminModelsKind } from "@shared/api/model-sets";
import { adminKeys } from "@/features/admin/admin-api";
import { createMarkSaves, markSavesFor, MarksOutdatedError, MARK_SAVE_TIMEOUT_MS, type MarksApi } from "@/features/admin/mark-saves";
import { ApiRequestError } from "@/lib/api";

type Pending = {
  ids: string[];
  novelty?: { modelId: string; on: boolean };
  revision: number | null | undefined;
  signal?: AbortSignal;
  resolve: (marks: AdminModelsKind) => void;
  reject: (error: unknown) => void;
};

function setup(starter: string[]) {
  const client = new QueryClient();
  const dto: AdminModelsDto = { image: { starter, novelties: [], revision: 1 }, video: { starter: ["v1"], novelties: [], revision: 1 } };
  client.setQueryData(adminKeys.models, dto);
  const calls: Pending[] = [];
  const api: MarksApi = {
    starter: vi.fn((_kind, ids: string[], revision, signal) => new Promise<AdminModelsKind>((resolve, reject) => calls.push({ ids, revision, signal, resolve, reject }))),
    novelty: vi.fn((_kind, modelId: string, on: boolean, revision, signal) =>
      new Promise<AdminModelsKind>((resolve, reject) => calls.push({ ids: [], novelty: { modelId, on }, revision, signal, resolve, reject })),
    ),
  };
  const saves = createMarkSaves(client, api);
  const shownKind = () => client.getQueryData<AdminModelsDto>(adminKeys.models)!.image;
  const shown = () => shownKind().starter;
  return { client, calls, api, saves, shown, shownKind };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
let nextRevision = 100;
const marks = (starter: string[], novelties: string[] = [], revision = ++nextRevision): AdminModelsKind => ({
  starter,
  novelties: novelties.map((modelId) => ({ modelId, markedAt: "2026-11-01T00:00:00.000Z", until: "2026-11-15T00:00:00.000Z" })),
  revision,
});

describe("сохранение стартового набора в админке", () => {
  it("быстрое «В стартовый» A, затем B: ответ на A не убирает B с экрана, на сервер списки уходят по одному", async () => {
    const { calls, saves, shown } = setup([]);
    const failed = vi.fn();
    saves.save("image", ["a"], failed);
    saves.save("image", ["a", "b"], failed);
    expect(shown()).toEqual(["a", "b"]);
    await flush();
    // Второй список не уходит, пока сервер не ответил на первый: иначе сервер мог бы записать их в обратном порядке.
    expect(calls).toHaveLength(1);
    calls[0]!.resolve(marks(["a"]));
    await flush();
    expect(shown()).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.ids).toEqual(["a", "b"]);
    calls[1]!.resolve(marks(["a", "b"]));
    await flush();
    expect(shown()).toEqual(["a", "b"]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("из нескольких списков, начатых во время ответа, на сервер уходит только последний", async () => {
    const { calls, saves, shown } = setup(["a"]);
    saves.save("image", ["a", "b"], () => {});
    saves.save("image", ["a", "b", "c"], () => {});
    saves.save("image", ["b", "c"], () => {});
    await flush();
    calls[0]!.resolve(marks(["a", "b"]));
    await flush();
    expect(calls.map((call) => call.ids)).toEqual([["a", "b"], ["b", "c"]]);
    expect(shown()).toEqual(["b", "c"]);
  });

  it("сбой устаревшего списка не мешает следующему; сбой последнего — сообщение", async () => {
    const { calls, saves, shown } = setup([]);
    const failed = vi.fn();
    saves.save("image", ["a"], failed);
    saves.save("image", ["a", "b"], failed);
    await flush();
    calls[0]!.reject(new Error("сеть"));
    await flush();
    expect(failed).not.toHaveBeenCalled();
    expect(shown()).toEqual(["a", "b"]);
    calls[1]!.reject(new Error("сеть"));
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("ответ сервера становится видом на экране, если новых списков нет; другая вкладка не затронута", async () => {
    const { client, calls, saves, shown } = setup([]);
    saves.save("image", ["b", "a"], () => {});
    await flush();
    calls[0]!.resolve(marks(["b"]));
    await flush();
    expect(shown()).toEqual(["b"]);
    expect(client.getQueryData<AdminModelsDto>(adminKeys.models)!.video.starter).toEqual(["v1"]);
  });

  it("перечитывание, пришедшее во время сохранения, не подменяет ждущий список: экран берёт его из очереди", async () => {
    const { client, calls, saves, shown } = setup(["x"]);
    saves.save("image", ["x", "b"], () => {});
    await flush();
    // Перечитывание принесло отметки сервера до записи: в кэше прежний набор, ждущий список — в очереди.
    client.setQueryData(adminKeys.models, saves.fresher({ image: marks(["x"], [], 1), video: marks(["v1"], [], 1) }));
    expect(shown()).toEqual(["x"]);
    expect(saves.pending("image")).toEqual(["x", "b"]);
    calls[0]!.resolve(marks(["x", "b"]));
    await flush();
    expect(saves.pending("image")).toBeNull();
  });

  it("очередь общая для QueryClient: повторное открытие раздела продолжает ту же очередь", async () => {
    const client = new QueryClient();
    const send = vi.fn(() => new Promise<AdminModelsKind>(() => {}));
    const api: MarksApi = { starter: send, novelty: send };
    const first = markSavesFor(client, api);
    first.save("image", ["a"], () => {});
    const second = markSavesFor(client, api);
    expect(second).toBe(first);
    second.save("image", ["a", "b"], () => {});
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(markSavesFor(new QueryClient(), api)).not.toBe(first);
  });

  it("зависший запрос кончается сроком: запрос отменён, сообщение, очередь свободна для следующего списка", async () => {
    vi.useFakeTimers();
    try {
      const { calls, saves } = setup([]);
      const failed = vi.fn();
      saves.save("image", ["a"], failed);
      await vi.advanceTimersByTimeAsync(MARK_SAVE_TIMEOUT_MS - 1);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls[0]!.signal?.aborted).toBe(true);
      expect(failed).toHaveBeenCalledTimes(1);
      saves.save("image", ["b"], failed);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.map((call) => call.ids)).toEqual([["a"], ["b"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("каждая запись несёт версию из ответа на предыдущую: брошенный по сроку запрос сервер отклонит", async () => {
    const { calls, saves } = setup([]);
    saves.save("image", ["a"], () => {});
    await flush();
    expect(calls[0]!.revision).toBe(1);
    calls[0]!.resolve(marks(["a"], [], 7));
    await flush();
    saves.save("image", ["a", "b"], () => {});
    void saves.novelty("image", "n", true);
    await flush();
    expect(calls[1]!.revision).toBe(7);
    calls[1]!.resolve(marks(["a", "b"], [], 8));
    await flush();
    expect(calls[2]!.revision).toBe(8);
  });

  it("две «Новинки» подряд: вторая уходит после ответа на первую, на экране обе", async () => {
    const { calls, saves, shownKind } = setup(["x"]);
    const first = saves.novelty("image", "a", true);
    const second = saves.novelty("image", "b", true);
    await flush();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve(marks(["x"], ["a"]));
    await first;
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.novelty).toEqual({ modelId: "b", on: true });
    calls[1]!.resolve(marks(["x"], ["b", "a"]));
    await second;
    expect(shownKind().novelties.map((mark) => mark.modelId)).toEqual(["b", "a"]);
  });

  it("ответ «Новинки», пока сохраняется набор, не возвращает старый набор; после сохранения — всё из ответов", async () => {
    const { calls, saves, shown, shownKind } = setup(["x"]);
    const marked = saves.novelty("image", "n", true);
    saves.save("image", ["x", "b"], () => {});
    await flush();
    calls[0]!.resolve(marks(["x"], ["n"]));
    await marked;
    expect(shown()).toEqual(["x", "b"]);
    expect(shownKind().novelties.map((mark) => mark.modelId)).toEqual(["n"]);
    await flush();
    calls[1]!.resolve(marks(["x", "b"], ["n"]));
    await flush();
    expect(shownKind()).toMatchObject({ starter: ["x", "b"], novelties: [{ modelId: "n" }] });
  });

  it("перечитывание, ушедшее до записи и пришедшее после ответа, не откатывает вкладку; другую — обновляет", async () => {
    const { client, calls, saves, shown } = setup(["x"]);
    saves.save("image", ["x", "b"], () => {});
    await flush();
    calls[0]!.resolve(marks(["x", "b"], [], 5));
    await flush();
    // Снимок собран сервером до записи: у картинок версия старше показанной, у видео — свежая.
    const loaded = saves.fresher({ image: marks(["x"], [], 4), video: marks(["v2"], [], 9) });
    client.setQueryData(adminKeys.models, loaded);
    expect(shown()).toEqual(["x", "b"]);
    expect(client.getQueryData<AdminModelsDto>(adminKeys.models)!.video.starter).toEqual(["v2"]);
    // Свежее перечитывание принимается.
    expect(saves.fresher({ image: marks(["y"], [], 6), video: marks(["v2"], [], 9) }).image.starter).toEqual(["y"]);
  });

  it("сбой «Новинки» — ошибка у вызова, очередь идёт дальше", async () => {
    const { calls, saves } = setup([]);
    const failed = saves.novelty("image", "a", true);
    saves.save("image", ["a"], () => {});
    await flush();
    calls[0]!.reject(new Error("сеть"));
    await expect(failed).rejects.toThrow("сеть");
    await flush();
    expect(calls[1]!.ids).toEqual(["a"]);
  });
});

const conflict = () => new ApiRequestError(409, { error: "conflict", message: "Отметки уже изменились — например, в другой вкладке. Экран обновлён, проверьте и сохраните снова" });

describe("версия отметок: та, которую видел админ", () => {
  it("правка другой вкладки, принесённая перечитыванием до отправки, не затирается: запись уходит с версией, при которой правили", async () => {
    const { client, calls, saves } = setup(["x"]);
    const marked = saves.novelty("image", "n", true);
    saves.save("image", ["x", "b"], () => {});
    await flush();
    // Пока ждём ответа на «Новинку», перечитывание принесло правку другой вкладки (версия 30).
    client.setQueryData(adminKeys.models, saves.fresher({ image: marks(["y"], [], 30), video: marks(["v1"], [], 1) }));
    calls[0]!.resolve(marks(["x"], ["n"], 20));
    await marked;
    await flush();
    // Набор правили, видя версию 1; после своей «Новинки» это версия 20, а не чужая 30 — сервер ответит 409.
    expect(calls[1]!.ids).toEqual(["x", "b"]);
    expect(calls[1]!.revision).toBe(20);
  });

  it("409: сообщение сервера у последнего списка, записи следом не уходят со старой версией, после перечитывания — от новой", async () => {
    const { client, calls, saves } = setup(["x"]);
    const failed = vi.fn();
    saves.save("image", ["x", "b"], failed);
    const queuedNovelty = saves.novelty("image", "n", true).catch((error: unknown) => error);
    await flush();
    calls[0]!.reject(conflict());
    await flush();
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ status: 409 }));
    const outdated = await queuedNovelty;
    expect(outdated).toBeInstanceOf(MarksOutdatedError);
    expect(outdated).toMatchObject({ alreadyShown: true });
    expect(calls).toHaveLength(1);
    // Экран перечитан — правки от новой версии уходят.
    client.setQueryData(adminKeys.models, saves.fresher({ image: marks(["y"], [], 40), video: marks(["v1"], [], 1) }));
    saves.save("image", ["y", "c"], failed);
    await flush();
    expect(calls[1]!.revision).toBe(40);
  });

  it("409 на устаревший список: ждущий следом список не уходит, сообщение — у него", async () => {
    const { calls, saves } = setup(["x"]);
    const first = vi.fn();
    const second = vi.fn();
    saves.save("image", ["x", "b"], first);
    saves.save("image", ["x", "b", "c"], second);
    await flush();
    calls[0]!.reject(conflict());
    await flush();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ status: 409 }));
    expect(calls).toHaveLength(1);
    expect(saves.pending("image")).toBeNull();
  });

  it("пустой ответ без отметок (версия null) старше первых отметок; ответ прежнего сервера без версии принимается", () => {
    const { client, saves } = setup([]);
    client.setQueryData(adminKeys.models, { image: marks(["a"], [], 5), video: marks([], [], null as unknown as number) });
    const stale = saves.fresher({ image: { starter: [], novelties: [], revision: null }, video: { starter: [], novelties: [], revision: null } });
    expect(stale.image.starter).toEqual(["a"]);
    const legacy = saves.fresher({ image: { starter: ["z"], novelties: [] } as unknown as AdminModelsKind, video: marks([], []) });
    expect(legacy.image.starter).toEqual(["z"]);
  });

  it("fresher сохраняет catalog при слиянии отметок", () => {
    const { client, saves } = setup(["a"]);
    const fakeCatalog = { priceVersion: "v1", markup: 1, models: [], priceTable: { version: "v1", models: {} }, video: { priceVersion: "v1", models: [] } };
    client.setQueryData(adminKeys.models, { image: marks(["a"], [], 5), video: marks(["v1"], [], 5), catalog: fakeCatalog });
    const merged = saves.fresher({ image: marks(["old"], [], 4), video: marks(["v1"], [], 5) });
    expect(merged.image.starter).toEqual(["a"]);
    expect(merged.catalog).toEqual(fakeCatalog);
  });

  it("правка после показанного отказа 409, до конца перечитывания, не пропадает молча: у неё своё сообщение", async () => {
    const { calls, saves } = setup(["x"]);
    const failed = vi.fn();
    saves.save("image", ["x", "b"], failed);
    await flush();
    calls[0]!.reject(conflict());
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    // Экран ещё не перечитан: правка сделана от отклонённых отметок, но об отказе админ уже знает — и правит снова.
    saves.save("image", ["x", "c"], failed);
    await flush();
    expect(calls).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(2);
    expect(failed.mock.calls[1]![0]).toBeInstanceOf(MarksOutdatedError);
    expect(failed.mock.calls[1]![0]).toMatchObject({ alreadyShown: false });
  });
});

describe("сервер ответил той же версией", () => {
  it("пустой набор поверх пустого: версия не сдвинулась — следующие записи уходят от неё, вкладка не виснет", async () => {
    const { calls, saves } = setup([]);
    saves.save("image", [], () => {});
    await flush();
    calls[0]!.resolve(marks([], [], 1));
    await flush();
    saves.save("image", ["a"], () => {});
    void saves.novelty("image", "n", true);
    await flush();
    expect(calls[1]!.revision).toBe(1);
    calls[1]!.resolve(marks(["a"], [], 2));
    await flush();
    expect(calls[2]!.revision).toBe(2);
  });

  it("ответы, замкнувшие цепочку версий в круг, не вешают вкладку: запись всё равно уходит", async () => {
    const { calls, saves } = setup([]);
    saves.save("image", ["a"], () => {});
    await flush();
    calls[0]!.resolve(marks(["a"], [], 5));
    await flush();
    // Ответ с версией старше той, от которой ушла запись: 1 → 5 → 1.
    saves.save("image", ["a", "b"], () => {});
    await flush();
    expect(calls[1]!.revision).toBe(5);
    calls[1]!.resolve(marks(["a", "b"], [], 1));
    await flush();
    saves.save("image", ["b"], () => {});
    await flush();
    expect(calls).toHaveLength(3);
  });
});

describe("очередь отметок переживает исключение", () => {
  it("обработчик отказа бросил исключение — следующие записи всё равно уходят", async () => {
    const { calls, saves } = setup([]);
    saves.save("image", ["a"], () => {
      throw new Error("сбой обработчика");
    });
    await flush();
    calls[0]!.reject(new ApiRequestError(500, { error: "internal", message: "сбой" }));
    await flush();
    saves.save("image", ["b"], vi.fn());
    const marked = saves.novelty("video", "v1", true);
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.ids).toEqual(["b"]);
    calls[1]!.resolve(marks(["b"]));
    await flush();
    expect(calls).toHaveLength(3);
    calls[2]!.resolve(marks(["v1"], ["v1"]));
    await expect(marked).resolves.toBeTruthy();
  });
});

