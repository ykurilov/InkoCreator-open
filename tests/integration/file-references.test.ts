import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { generations, references, results } from "@server/db/schema";
import { fileKey } from "@server/files";
import { fileKeysReferenced } from "@server/files/referenced";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Уборка файлов после сорванной записи спрашивает базу: файл, на который ссылается хоть одна строка, не удаляется.

const testDb = useTestDatabase();

describe("fileKeysReferenced", () => {
  it("находит ссылку из работы, референса и маски правки кистью; ничейные ключи — нет", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const me = await loginAs(db, { balance: 100_000 });
    const key = (kind: "original" | "thumb" | "reference" | "mask") => fileKey(me.user.id, kind, crypto.randomUUID(), kind === "original" || kind === "mask" ? "png" : "webp");

    const orphan = key("original");
    expect(await fileKeysReferenced(db, [orphan])).toBe(false);
    expect(await fileKeysReferenced(db, [])).toBe(false);

    const launched = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })));
    const resultId: string = (await launched.json()).results[0].id;
    const original = key("original");
    await db.update(results).set({ originalKey: original }).where(eq(results.id, resultId));
    expect(await fileKeysReferenced(db, [orphan, original])).toBe(true);

    const thumb = key("thumb");
    await db.insert(references).values({ id: crypto.randomUUID(), userId: me.user.id, source: "upload", fileKey: key("reference"), thumbKey: thumb });
    expect(await fileKeysReferenced(db, [thumb])).toBe(true);

    const mask = key("mask");
    const [generation] = await db.select({ id: generations.id }).from(generations).where(eq(generations.userId, me.user.id));
    await db
      .update(generations)
      .set({ params: sql`jsonb_set(coalesce(${generations.params}, '{}'::jsonb), '{edit}', jsonb_build_object('maskKey', ${mask}::text))` })
      .where(eq(generations.id, generation!.id));
    expect(await fileKeysReferenced(db, [mask])).toBe(true);
  });
});
