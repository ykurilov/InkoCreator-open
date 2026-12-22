import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { ModelSet, ModelSetOp, ModelSetsDto } from "@shared/model-sets";
import { bumpUsage, createModelSetSaves, modelSetsKey } from "@/features/model-sets/saves";

const dto = (image: string[]): ModelSetsDto => ({
  image: { models: image, orderMode: "usage", removed: [] },
  video: { models: ["v1"], orderMode: "usage", removed: [] },
  usage: { image: {}, video: {} },
  novelties: [],
});

type Pending = { op: ModelSetOp; resolve: (set: ModelSet) => void; reject: (error: unknown) => void };

function setup(models: string[]) {
  const client = new QueryClient();
  client.setQueryData(modelSetsKey, dto(models));
  const calls: Pending[] = [];
  const send = vi.fn((_kind: string, op: ModelSetOp) => new Promise<ModelSet>((resolve, reject) => calls.push({ op, resolve, reject })));
  const saves = createModelSetSaves(client, send, { retryDelayMs: 0 });
  const image = () => client.getQueryData<ModelSetsDto>(modelSetsKey)!.image;
  return { client, calls, send, saves, image };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("сохранение набора в фоне", () => {
  it("изменение видно сразу, на сервер уходит по одному, ответ сервера становится сохранённым видом", async () => {
    const { calls, saves, image } = setup(["a", "b"]);
    void saves.apply("image", { op: "add", modelId: "c" }, () => {});
    void saves.apply("image", { op: "remove", modelId: "a" }, () => {});
    expect(image().models).toEqual(["b", "c"]);
    await flush();
    expect(calls).toHaveLength(1);
    // Ответ на первое изменение не затирает второе, ещё не сохранённое.
    calls[0]!.resolve({ models: ["a", "b", "c"], orderMode: "usage", removed: [] });
    await flush();
    expect(image().models).toEqual(["b", "c"]);
    expect(calls).toHaveLength(2);
    calls[1]!.resolve({ models: ["b", "c", "x"], orderMode: "usage", removed: ["a"] });
    await flush();
    expect(image()).toEqual({ models: ["b", "c", "x"], orderMode: "usage", removed: ["a"] });
  });

  it("не сохранилось и после повтора — список возвращается к сохранённому, остальные изменения остаются", async () => {
    const { calls, saves, image } = setup(["a", "b"]);
    const failed = vi.fn();
    void saves.apply("image", { op: "add", modelId: "c" }, failed);
    void saves.apply("image", { op: "add", modelId: "d" }, () => {});
    await flush();
    calls[0]!.reject(new Error("сеть"));
    await flush();
    // Повтор того же изменения.
    expect(calls).toHaveLength(2);
    expect(calls[1]!.op).toEqual({ op: "add", modelId: "c" });
    calls[1]!.reject(new Error("сеть"));
    await flush();
    expect(failed).toHaveBeenCalledOnce();
    expect(image().models).toEqual(["a", "b", "d"]);
  });

  it("частота: запуск модели прибавляет единицу на своей вкладке", () => {
    const { client } = setup(["a"]);
    bumpUsage(client, "image", "a");
    bumpUsage(client, "image", "a");
    bumpUsage(client, "video", "v1");
    expect(client.getQueryData<ModelSetsDto>(modelSetsKey)!.usage).toEqual({ image: { a: 2 }, video: { v1: 1 } });
  });
});
