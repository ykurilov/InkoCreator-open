import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createFakeProvider } from "@server/providers/fake";
import type { ImageTask, VideoTask } from "@server/providers/types";

const task = (patch: Partial<ImageTask> = {}): ImageTask => ({
  taskId: crypto.randomUUID(),
  modelId: "gpt-image-2.5-flare",
  prompt: "яблоко",
  width: 1024,
  height: 1024,
  resolution: "1K",
  quality: "low",
  count: 3,
  references: [],
  ...patch,
});

describe("подделка провайдера", () => {
  it("успех: сначала processing, после задержки — все варианты с разными imageId и маленькой WEBP", async () => {
    let now = 0;
    const fake = createFakeProvider({ delayMs: 1000, now: () => now });
    const t = task();
    await expect(fake.submit(t)).resolves.toEqual({ kind: "accepted" });
    await expect(fake.poll([t.taskId])).resolves.toEqual([{ kind: "processing", taskId: t.taskId }]);
    now = 1000;
    const events = await fake.poll([t.taskId]);
    expect(events).toHaveLength(3);
    expect(new Set(events.map((e) => (e.kind === "image" ? e.imageId : null))).size).toBe(3);
    const image = events[0]!;
    expect(image.kind).toBe("image");
    if (image.kind !== "image") return;
    expect(image.costUsd).toBeNull();
    const bytes = new Uint8Array(await (await fetch(image.url)).arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe("WEBP");
  });

  it("повторный опрос отдаёт те же imageId (как Runware)", async () => {
    const fake = createFakeProvider({ delayMs: 0 });
    const t = task({ count: 2 });
    await fake.submit(t);
    const first = await fake.poll([t.taskId]);
    expect(await fake.poll([t.taskId])).toEqual(first);
  });

  it.each([
    ["partial", ["image", "failed"]],
    ["error", ["failed"]],
    ["content_rejected", ["failed"]],
    ["hang", ["processing"]],
  ] as const)("сценарий %s", async (scenario, kinds) => {
    const fake = createFakeProvider({ delayMs: 0, scenario });
    const t = task({ count: 2 });
    await fake.submit(t);
    const events = await fake.poll([t.taskId]);
    expect([...new Set(events.map((e) => e.kind))]).toEqual(kinds);
    if (scenario === "content_rejected") expect(events[0]).toMatchObject({ code: "content_rejected" });
    if (scenario === "error") expect(events[0]).toMatchObject({ code: "provider_unavailable" });
  });

  it("retry_later: первая отправка не принята, вторая принята", async () => {
    const fake = createFakeProvider({ delayMs: 0, scenario: "retry_later" });
    const t = task();
    await expect(fake.submit(t)).resolves.toEqual({ kind: "retry_later", afterMs: expect.any(Number) });
    await expect(fake.poll([t.taskId], { verifyUnknown: true })).resolves.toEqual([{ kind: "unknown_task", taskId: t.taskId }]);
    await expect(fake.submit(t)).resolves.toEqual({ kind: "accepted" });
    expect(fake.submitted.map((s) => s.taskId)).toEqual([t.taskId, t.taskId]);
  });

  it("rejected: задача не принята", async () => {
    const fake = createFakeProvider({ scenario: "rejected" });
    await expect(fake.submit(task())).resolves.toMatchObject({ kind: "rejected", code: "invalid_request" });
  });

  it("сценарий выбирается функцией по задаче или меткой [fake:…] в запросе", async () => {
    const byFunction = createFakeProvider({ delayMs: 0, scenario: (t) => (t.count === 1 ? "error" : "success") });
    const one = task({ count: 1 });
    await byFunction.submit(one);
    expect((await byFunction.poll([one.taskId]))[0]!.kind).toBe("failed");

    const byPrompt = createFakeProvider({ delayMs: 0 });
    const marked = task({ prompt: "кот [fake:content_rejected]" });
    await byPrompt.submit(marked);
    expect(await byPrompt.poll([marked.taskId])).toEqual([expect.objectContaining({ code: "content_rejected" })]);
  });

  it("незнакомая задача: processing, а с verifyUnknown — unknown_task", async () => {
    const fake = createFakeProvider();
    await expect(fake.poll(["nope"])).resolves.toEqual([{ kind: "processing", taskId: "nope" }]);
    await expect(fake.poll(["nope"], { verifyUnknown: true })).resolves.toEqual([{ kind: "unknown_task", taskId: "nope" }]);
  });
});

const videoTask = (patch: Partial<VideoTask> = {}): VideoTask => ({
  kind: "video",
  taskId: crypto.randomUUID(),
  modelId: "minimax-h3-fast",
  prompt: "яблоко катится по столу",
  duration: 4,
  size: { width: 864, height: 480 },
  frames: [],
  references: [],
  count: 2,
  ...patch,
});

const tinyMp4 = readFileSync(new URL("../fixtures/video/tiny.mp4", import.meta.url));

describe("подделка провайдера: видео", () => {
  it("успех: processing, после задержки — по событию video на вариант с разными videoId и tiny.mp4 внутри", async () => {
    let now = 0;
    const fake = createFakeProvider({ delayMs: 1000, now: () => now });
    const t = videoTask({ count: 3 });
    await expect(fake.submit(t)).resolves.toEqual({ kind: "accepted" });
    await expect(fake.poll([t.taskId])).resolves.toEqual([{ kind: "processing", taskId: t.taskId }]);
    now = 1000;
    const events = await fake.poll([t.taskId]);
    expect(events).toHaveLength(3);
    expect(events.every((e) => e.kind === "video" && e.taskId === t.taskId)).toBe(true);
    expect(new Set(events.map((e) => (e.kind === "video" ? e.videoId : null))).size).toBe(3);
    const video = events[0]!;
    if (video.kind !== "video") throw new Error("ожидалось событие video");
    expect(video.costUsd).toBeNull();
    // Как у картинок: адрес — data URI, сеть не нужна. Внутри — файл из tests/fixtures/video.
    expect(video.url.startsWith("data:video/mp4;base64,")).toBe(true);
    expect(Buffer.from(video.url.slice(video.url.indexOf(",") + 1), "base64").equals(tinyMp4)).toBe(true);
  });

  it("повторный опрос отдаёт те же videoId (как Runware)", async () => {
    const fake = createFakeProvider({ delayMs: 0 });
    const t = videoTask();
    await fake.submit(t);
    const first = await fake.poll([t.taskId]);
    expect(first).toHaveLength(2);
    expect(await fake.poll([t.taskId])).toEqual(first);
  });

  it.each([
    ["error", "failed", "provider_unavailable"],
    ["content_rejected", "failed", "content_rejected"],
    ["hang", "processing", undefined],
  ] as const)("сценарий %s", async (scenario, kind, code) => {
    const fake = createFakeProvider({ delayMs: 0, scenario });
    const t = videoTask();
    await fake.submit(t);
    const events = await fake.poll([t.taskId]);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe(kind);
    if (code) expect(events[0]).toMatchObject({ code });
  });

  it("slow: готово только через slowMs, а не через обычную задержку", async () => {
    let now = 0;
    const fake = createFakeProvider({ delayMs: 100, slowMs: 60_000, now: () => now });
    const t = videoTask({ prompt: "медленное [fake:slow]" });
    await fake.submit(t);
    now = 59_999;
    expect(await fake.poll([t.taskId])).toEqual([{ kind: "processing", taskId: t.taskId }]);
    now = 60_000;
    expect((await fake.poll([t.taskId])).map((e) => e.kind)).toEqual(["video", "video"]);
  });

  it("late: приходит уже после срока видео — через lateMs", async () => {
    let now = 0;
    const fake = createFakeProvider({ delayMs: 100, lateMs: 50 * 60_000, now: () => now });
    const t = videoTask({ prompt: "опоздавшее [fake:late]" });
    await fake.submit(t);
    now = 45 * 60_000;
    expect(await fake.poll([t.taskId])).toEqual([{ kind: "processing", taskId: t.taskId }]);
    now = 50 * 60_000;
    expect((await fake.poll([t.taskId])).map((e) => e.kind)).toEqual(["video", "video"]);
  });

  it("по умолчанию slow дольше обычной задержки, а late — дольше срока в 45 минут", async () => {
    let now = 0;
    const fake = createFakeProvider({ now: () => now });
    const slow = videoTask({ prompt: "[fake:slow]" });
    const late = videoTask({ prompt: "[fake:late]" });
    await fake.submit(slow);
    await fake.submit(late);
    now = 5_000;
    expect((await fake.poll([slow.taskId]))[0]!.kind).toBe("processing");
    now = 45 * 60_000;
    expect((await fake.poll([late.taskId]))[0]!.kind).toBe("processing");
  });

  it("сценарий видео выбирается функцией по задаче", async () => {
    const fake = createFakeProvider({ delayMs: 0, scenario: (t) => (t.kind === "video" ? "error" : "success") });
    const t = videoTask();
    await fake.submit(t);
    expect((await fake.poll([t.taskId]))[0]!.kind).toBe("failed");
  });

  it("submitted хранит и задачи видео", async () => {
    const fake = createFakeProvider({ delayMs: 0 });
    const t = videoTask();
    await fake.submit(t);
    expect(fake.submitted).toEqual([t]);
  });

  it("картинки с метками slow и late не ломаются: ведут себя как успех со своей задержкой", async () => {
    let now = 0;
    const fake = createFakeProvider({ delayMs: 0, slowMs: 1000, now: () => now });
    const t = task({ prompt: "яблоко [fake:slow]", count: 1 });
    await fake.submit(t);
    expect((await fake.poll([t.taskId]))[0]!.kind).toBe("processing");
    now = 1000;
    expect((await fake.poll([t.taskId]))[0]!.kind).toBe("image");
  });
});
