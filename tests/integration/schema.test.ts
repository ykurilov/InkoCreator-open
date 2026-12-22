import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { migrationsFolder } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import * as schema from "@server/db/schema";
import {
  creditLotMoves,
  creditLots,
  creditOperations,
  generationReferences,
  generations,
  providerTasks,
  references,
  results,
  users,
  type GenerationParams,
} from "@server/db/schema";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function makeUser(balance = 0) {
  const id = newId();
  await testDb.current.db.insert(users).values({ id, email: `${id}@example.com`, balance, access: "active" });
  return id;
}

async function makeGeneration(userId: string) {
  const id = newId();
  await testDb.current.db.insert(generations).values({
    id,
    providerTaskId: newProviderTaskId(),
    userId,
    clientId: newId(),
    prompt: "кот",
    modelId: "gpt-image-2.5-flare",
    params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 },
    count: 2,
    pricePerImage: 6,
    priceTotal: 12,
    priceVersion: "test",
    deadlineAt: new Date(Date.now() + 60_000),
  });
  return id;
}

const pgCode = (error: unknown) => (error as { cause?: { code?: string } }).cause?.code;

async function expectPgError(work: Promise<unknown>, code: string) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, "ожидалась ошибка базы").not.toBeNull();
  expect(pgCode(error)).toBe(code);
}

describe("схема базы", () => {
  it("баланс не уходит в минус", async () => {
    const userId = await makeUser(5);
    await expectPgError(
      testDb.current.db.execute(sql`update users set balance = balance - 10 where id = ${userId}`),
      "23514",
    );
  });

  it("почта хранится только в нижнем регистре", async () => {
    await expectPgError(testDb.current.db.insert(users).values({ id: newId(), email: "Big@Example.com" }), "23514");
  });

  it("одно списание на генерацию, один возврат на вариант", async () => {
    const userId = await makeUser(100);
    const generationId = await makeGeneration(userId);
    const charge = { userId, kind: "charge" as const, amount: -12, balanceAfter: 88, generationId };
    await testDb.current.db.insert(creditOperations).values({ id: newId(), ...charge });
    await expectPgError(testDb.current.db.insert(creditOperations).values({ id: newId(), ...charge }), "23505");

    const refund = { userId, kind: "refund" as const, amount: 6, balanceAfter: 94, generationId, variantIndex: 1 };
    await testDb.current.db.insert(creditOperations).values({ id: newId(), ...refund });
    await expectPgError(testDb.current.db.insert(creditOperations).values({ id: newId(), ...refund }), "23505");
    await testDb.current.db
      .insert(creditOperations)
      .values({ id: newId(), ...refund, variantIndex: 0, balanceAfter: 100 });
  });

  it("одно начисление на clientId", async () => {
    const userId = await makeUser();
    const grant = { userId, kind: "grant" as const, amount: 1000, balanceAfter: 1000, clientId: newId() };
    await testDb.current.db.insert(creditOperations).values({ id: newId(), ...grant });
    await expectPgError(testDb.current.db.insert(creditOperations).values({ id: newId(), ...grant }), "23505");
  });

  it("повтор запуска с тем же clientId и двойной вариант отклоняются", async () => {
    const userId = await makeUser();
    const generationId = await makeGeneration(userId);
    const [existing] = await testDb.current.db.select().from(generations).where(sql`id = ${generationId}`);
    await expectPgError(
      testDb.current.db.insert(generations).values({ ...existing!, id: newId(), providerTaskId: newProviderTaskId() }),
      "23505",
    );
    const variant = { generationId, userId, variantIndex: 0, width: 1024, height: 1024 };
    await testDb.current.db.insert(results).values({ id: newId(), ...variant });
    await expectPgError(testDb.current.db.insert(results).values({ id: newId(), ...variant }), "23505");
  });

  it("пустой запрос не сохраняется", async () => {
    const userId = await makeUser();
    await expectPgError(
      testDb.current.db.insert(generations).values({
        id: newId(),
        providerTaskId: newProviderTaskId(),
        userId,
        clientId: newId(),
        prompt: "   ",
        modelId: "x",
        params: { resolution: "1K", aspect: "1:1", width: 1, height: 1 },
        count: 1,
        pricePerImage: 1,
        priceTotal: 1,
        priceVersion: "t",
        deadlineAt: new Date(),
      }),
      "23514",
    );
  });

  it("у видео пустой запрос можно (оживить первый кадр), длиннее 32000 — нельзя", async () => {
    const userId = await makeUser();
    const row = (prompt: string) => ({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      userId,
      clientId: newId(),
      kind: "video" as const,
      prompt,
      modelId: "minimax-h3-fast",
      params: { kind: "video" as const, mode: "first-frame", duration: 5, resolution: "480p", aspect: "16:9", sound: "always" as const },
      count: 1,
      pricePerImage: 1,
      priceTotal: 1,
      priceVersion: "video-t",
      deadlineAt: new Date(),
    });
    await testDb.current.db.insert(generations).values(row(""));
    await expectPgError(testDb.current.db.insert(generations).values(row("а".repeat(32_001))), "23514");
  });
});

const videoParams: GenerationParams = {
  kind: "video",
  duration: 5,
  resolution: "1080p",
  aspect: "9:16",
  sound: "on",
  mode: "text",
};

async function makeVideoGeneration(userId: string) {
  const id = newId();
  await testDb.current.db.insert(generations).values({
    id,
    providerTaskId: newProviderTaskId(),
    userId,
    clientId: newId(),
    prompt: "волна",
    modelId: "kling-4.0",
    kind: "video",
    params: videoParams,
    count: 1,
    pricePerImage: 790,
    priceTotal: 790,
    priceVersion: "video-test",
    deadlineAt: new Date(Date.now() + 2_700_000),
  });
  return id;
}

const readyVideo = {
  status: "ready" as const,
  kind: "video" as const,
  width: 1080,
  height: 1920,
  originalKey: "u/x/video/a.mp4",
  previewKey: "u/x/preview/a.webp",
  thumbKey: "u/x/thumb/a.webp",
  clipKey: "u/x/clip/a.mp4",
  lastFrameKey: "u/x/frame/a.png",
  durationMs: 5040,
  hasAudio: true,
};

describe("схема базы: видео", () => {
  it("готовое видео принимается только с полным набором файлов и сведений", async () => {
    const userId = await makeUser();
    const generationId = await makeVideoGeneration(userId);
    const db = testDb.current.db;
    await db.insert(results).values({ id: newId(), generationId, userId, variantIndex: 0, ...readyVideo });

    const required = [
      "originalKey",
      "previewKey",
      "thumbKey",
      "clipKey",
      "lastFrameKey",
      "durationMs",
      "hasAudio",
    ] as const;
    for (const [index, field] of required.entries()) {
      await expectPgError(
        db.insert(results).values({
          id: newId(),
          generationId,
          userId,
          variantIndex: index + 1,
          ...readyVideo,
          [field]: null,
        }),
        "23514",
      );
    }
    // «В работе» у видео может быть пустым: файлов ещё нет.
    await db
      .insert(results)
      .values({ id: newId(), generationId, userId, variantIndex: 9, kind: "video", width: 1080, height: 1920 });
  });

  it("просроченное готовое видео: с fileExpiredAt без originalKey и clipKey принимается, а с ними или без превью — отклоняется", async () => {
    const userId = await makeUser();
    const generationId = await makeVideoGeneration(userId);
    const db = testDb.current.db;
    const expired = { ...readyVideo, originalKey: null, clipKey: null, fileExpiredAt: new Date() };
    await db.insert(results).values({ id: newId(), generationId, userId, variantIndex: 0, ...expired });

    // С fileExpiredAt, но оставшимся originalKey или clipKey — отклоняется.
    await expectPgError(
      db.insert(results).values({ id: newId(), generationId, userId, variantIndex: 1, ...expired, originalKey: readyVideo.originalKey }),
      "23514",
    );
    await expectPgError(
      db.insert(results).values({ id: newId(), generationId, userId, variantIndex: 2, ...expired, clipKey: readyVideo.clipKey }),
      "23514",
    );
    // Без previewKey — отклоняется даже с fileExpiredAt.
    await expectPgError(
      db.insert(results).values({ id: newId(), generationId, userId, variantIndex: 3, ...expired, previewKey: null }),
      "23514",
    );
  });

  it("источник референса: result и video_frame требуют result_id, upload — file_key", async () => {
    const userId = await makeUser();
    const generationId = await makeVideoGeneration(userId);
    const db = testDb.current.db;
    const resultId = newId();
    await db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, ...readyVideo });

    await expectPgError(db.insert(references).values({ id: newId(), userId, source: "video_frame" }), "23514");
    await expectPgError(db.insert(references).values({ id: newId(), userId, source: "result" }), "23514");
    await expectPgError(db.insert(references).values({ id: newId(), userId, source: "upload" }), "23514");
    await db.insert(references).values({ id: newId(), userId, source: "video_frame", resultId });
    await db.insert(references).values({ id: newId(), userId, source: "result", resultId });
    await db.insert(references).values({ id: newId(), userId, source: "upload", fileKey: "u/x/reference/r.png" });
  });

  it("первичный ключ связей референсов — (generation_id, role, position)", async () => {
    const userId = await makeUser();
    const generationId = await makeVideoGeneration(userId);
    const db = testDb.current.db;
    const referenceId = newId();
    await db.insert(references).values({ id: referenceId, userId, source: "upload", fileKey: "u/x/reference/r.png" });

    const link = { generationId, referenceId, position: 0 };
    await db.insert(generationReferences).values({ ...link, role: "first_frame" });
    // Тот же номер места под другой ролью — можно; по умолчанию роль «reference».
    await db.insert(generationReferences).values({ ...link, role: "last_frame" });
    await db.insert(generationReferences).values(link);
    await expectPgError(db.insert(generationReferences).values({ ...link, role: "first_frame" }), "23505");
    await expectPgError(db.insert(generationReferences).values(link), "23505");
  });

  it("индекс фонового опроса поздних видео — частичный по late_watch_until", async () => {
    const { rows } = await testDb.current.db.execute<{ indexdef: string }>(
      sql`select indexdef from pg_indexes where tablename = 'generations' and indexdef ilike '%late_watch_until%'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/WHERE .*kind.*video.*late_watch_until IS NOT NULL/i);
  });
});

describe("схема базы: карты персонажа", () => {
  it("карта — свой референс пользователя, одна строка на референс", async () => {
    const userId = await makeUser();
    const db = testDb.current.db;
    const referenceId = newId();
    await db.insert(schema.references).values({ id: referenceId, userId, source: "upload", fileKey: `${userId}/reference/${referenceId}.webp` });
    await db.insert(schema.characterSheets).values({ referenceId, userId });
    const [row] = await db.select().from(schema.characterSheets).where(sql`reference_id = ${referenceId}`);
    expect(row).toMatchObject({ referenceId, userId, createdAt: expect.any(Date) });
    await expectPgError(db.insert(schema.characterSheets).values({ referenceId, userId }), "23505");
  });

  it("карта только у существующего референса", async () => {
    const userId = await makeUser();
    await expectPgError(testDb.current.db.insert(schema.characterSheets).values({ referenceId: newId(), userId }), "23503");
  });
});

describe("миграции", () => {
  it("миграции описывают ровно схему drizzle: генератор не находит расхождений", async () => {
    const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
    const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
    const last = journal.entries.at(-1)!;
    const snapshot = JSON.parse(readFileSync(join(migrationsFolder, "meta", `${last.tag.slice(0, 4)}_snapshot.json`), "utf8"));
    const current = generateDrizzleJson(schema, snapshot.id);
    expect(await generateMigration(snapshot, current)).toEqual([]);
  });
});

describe("схема базы: задачи у поставщика", () => {
  const task = (generationId: string, patch: Partial<typeof providerTasks.$inferInsert> = {}) => ({
    id: newId(),
    generationId,
    provider: "runware" as const,
    variantIndex: null,
    idempotencyKey: `${generationId}:1`,
    ...patch,
  });

  it("поставщик генерации по умолчанию — Runware", async () => {
    const generationId = await makeGeneration(await makeUser());
    const [row] = await testDb.current.db.select().from(generations).where(sql`${generations.id} = ${generationId}`);
    expect(row!.provider).toBe("runware");
  });

  it("поставщики — Runware, ElevenLabs и local", () => {
    expect(schema.generationProvider.enumValues).toEqual(["runware", "elevenlabs", "local"]);
  });

  it("ключ повтора и номер задачи уникальны; одна задача на генерацию, попытку и вариант", async () => {
    const db = testDb.current.db;
    const userId = await makeUser();
    const generationId = await makeGeneration(userId);
    const other = await makeGeneration(userId);
    await db.insert(providerTasks).values(task(generationId, { externalId: "media_1" }));
    expect((await db.select().from(providerTasks).where(sql`${providerTasks.generationId} = ${generationId}`))[0]).toMatchObject({
      attempt: 1,
      status: "queued",
      costUsd: null,
    });
    // Тот же ключ повтора.
    await expectPgError(db.insert(providerTasks).values(task(other, { idempotencyKey: `${generationId}:1` })), "23505");
    // Тот же номер задачи.
    await expectPgError(db.insert(providerTasks).values(task(other, { idempotencyKey: "k2", externalId: "media_1" })), "23505");
    // Вторая задача на всю генерацию в той же попытке.
    await expectPgError(db.insert(providerTasks).values(task(generationId, { idempotencyKey: "k3" })), "23505");
    // Задача варианта — отдельная от задачи на всю генерацию, но одна на вариант и попытку.
    await db.insert(providerTasks).values(task(generationId, { variantIndex: 0, idempotencyKey: "v0" }));
    await expectPgError(db.insert(providerTasks).values(task(generationId, { variantIndex: 0, idempotencyKey: "v0b" })), "23505");
    // Следующая попытка — отдельная задача.
    await db.insert(providerTasks).values(task(generationId, { attempt: 2, idempotencyKey: `${generationId}:2` }));
    // Только у существующей генерации.
    await expectPgError(db.insert(providerTasks).values(task(newId(), { idempotencyKey: "k4" })), "23503");
  });

  it("другого поставщика, кроме Runware и local, база не принимает", async () => {
    const generationId = await makeGeneration(await makeUser());
    await expectPgError(
      testDb.current.db.execute(sql`
        insert into provider_tasks (id, generation_id, provider, idempotency_key)
        values (${newId()}, ${generationId}, 'pika', 'k')`),
      "22P02",
    );
  });
});

describe("схема базы: кредиты с партиями", () => {
  const lot = (userId: string, patch: Partial<typeof creditLots.$inferInsert> = {}) => ({
    id: newId(),
    userId,
    credits: 100,
    remaining: 100,
    expiresAt: new Date(Date.now() + 86_400_000),
    ...patch,
  });

  async function makeLot(userId: string, patch: Partial<typeof creditLots.$inferInsert> = {}) {
    const row = lot(userId, patch);
    await testDb.current.db.insert(creditLots).values(row);
    return row.id;
  }

  it("виды операций — начисление, снятие админом, списание, возврат и сгорание", () => {
    expect(schema.creditOperationKind.enumValues).toEqual(["grant", "debit", "charge", "refund", "expire"]);
  });

  it("у пользователя срочная часть не больше всего баланса и не отрицательна", async () => {
    const userId = await makeUser(50);
    const set = (expiring: number) =>
      testDb.current.db.execute(sql`update users set expiring_balance = ${expiring} where id = ${userId}`);
    await set(50);
    await expectPgError(set(51), "23514");
    await expectPgError(set(-1), "23514");
  });

  it("партия: кредитов больше нуля, остаток от нуля до всех кредитов партии", async () => {
    const userId = await makeUser();
    const db = testDb.current.db;
    await makeLot(userId, { remaining: 0 });
    await expectPgError(db.insert(creditLots).values(lot(userId, { credits: 0, remaining: 0 })), "23514");
    await expectPgError(db.insert(creditLots).values(lot(userId, { remaining: 101 })), "23514");
    await expectPgError(db.insert(creditLots).values(lot(userId, { remaining: -1 })), "23514");
    await expectPgError(db.insert(creditLots).values(lot(newId())), "23503");
  });

  it("сгорание — только из своей партии и целиком, начисление партией — целиком в неё", async () => {
    const userId = await makeUser(100);
    const db = testDb.current.db;
    const lotId = await makeLot(userId);
    const operation = { userId, balanceAfter: 100 };
    // Начисление партией: вся сумма срочная; без партии — несрочное.
    await db.insert(creditOperations).values({ id: newId(), ...operation, kind: "grant", amount: 100, expiringAmount: 100, creditLotId: lotId });
    await db.insert(creditOperations).values({ id: newId(), ...operation, kind: "grant", amount: 10 });
    await expectPgError(
      db.insert(creditOperations).values({ id: newId(), ...operation, kind: "grant", amount: 100, expiringAmount: 40, creditLotId: lotId }),
      "23514",
    );
    // Сгорание: минус, с партией и целиком срочное.
    await db.insert(creditOperations).values({ id: newId(), ...operation, kind: "expire", amount: -100, expiringAmount: -100, creditLotId: lotId });
    await expectPgError(db.insert(creditOperations).values({ id: newId(), ...operation, kind: "expire", amount: -100, expiringAmount: -100 }), "23514");
    await expectPgError(
      db.insert(creditOperations).values({ id: newId(), ...operation, kind: "expire", amount: -100, expiringAmount: -50, creditLotId: lotId }),
      "23514",
    );
    await expectPgError(
      db.insert(creditOperations).values({ id: newId(), ...operation, kind: "expire", amount: 100, expiringAmount: 100, creditLotId: lotId }),
      "23514",
    );
  });

  it("списание и возврат с партией не связаны; срочная часть — того же знака и не больше суммы", async () => {
    const userId = await makeUser(100);
    const db = testDb.current.db;
    const lotId = await makeLot(userId);
    const generationId = await makeGeneration(userId);
    const charge = { userId, kind: "charge" as const, generationId, balanceAfter: 88 };
    await expectPgError(db.insert(creditOperations).values({ id: newId(), ...charge, amount: -12, expiringAmount: -12, creditLotId: lotId }), "23514");
    await expectPgError(db.insert(creditOperations).values({ id: newId(), ...charge, amount: -12, expiringAmount: 5 }), "23514");
    await expectPgError(db.insert(creditOperations).values({ id: newId(), ...charge, amount: -12, expiringAmount: -13 }), "23514");
    await db.insert(creditOperations).values({ id: newId(), ...charge, amount: -12, expiringAmount: -7 });
  });

  it("откуда списано: одна строка на операцию и партию, обе должны существовать", async () => {
    const userId = await makeUser(100);
    const db = testDb.current.db;
    const lotId = await makeLot(userId);
    const generationId = await makeGeneration(userId);
    const operationId = newId();
    await db.insert(creditOperations).values({ id: operationId, userId, kind: "charge", amount: -12, balanceAfter: 88, generationId, expiringAmount: -12 });
    await db.insert(creditLotMoves).values({ operationId, lotId, amount: -12 });
    await expectPgError(db.insert(creditLotMoves).values({ operationId, lotId, amount: -1 }), "23505");
    await expectPgError(db.insert(creditLotMoves).values({ operationId, lotId: newId(), amount: -1 }), "23503");
    await expectPgError(db.insert(creditLotMoves).values({ operationId: newId(), lotId, amount: -1 }), "23503");
  });
});

describe("схема базы: выделения на картинке", () => {
  const insertMask = (userId: string, area: string) =>
    testDb.current.db.execute(sql`
      insert into image_masks (id, user_id, source_key, area, model, status)
      values (${newId()}, ${userId}, ${`${userId}/${newId()}`}, ${area}, 'local:test', 'ready')`);

  it("область выделения — только sky или subject", async () => {
    const userId = await makeUser();
    await insertMask(userId, "sky");
    await insertMask(userId, "subject");
    await expectPgError(insertMask(userId, "skin"), "23514");
    await expectPgError(insertMask(userId, "face"), "23514");
  });
});
