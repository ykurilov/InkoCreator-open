import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { buildRecord, redact } from "@server/error-log/record";

// Журнал ошибок: одна строка JSON на событие (docs/error-log.md). Секреты и почта в журнал не попадают.

const now = new Date("2026-11-04T10:00:00.000Z");

describe("запись журнала", () => {
  it("собирает время, уровень, событие, место, запрос, пользователя, генерацию и ошибку", () => {
    const error = new TypeError("нет поля size");
    const record = buildRecord({
      level: "error",
      event: "generation.submit_failed",
      error,
      fields: {
        module: "generation/jobs",
        generationId: "g1",
        model: "runware:101@1",
        provider: "runware",
        credits: 12,
        costUsd: 0.04,
        money: true,
        details: { attempt: 2 },
      },
      context: { requestId: "r1", route: "POST /api/generations", userId: "u1" },
      instance: "abc123",
      now,
    });
    expect(record).toMatchObject({
      time: "2026-11-04T10:00:00.000Z",
      level: "error",
      event: "generation.submit_failed",
      instance: "abc123",
      module: "generation/jobs",
      route: "POST /api/generations",
      requestId: "r1",
      userId: "u1",
      generationId: "g1",
      model: "runware:101@1",
      provider: "runware",
      credits: 12,
      costUsd: 0.04,
      money: true,
      errorName: "TypeError",
      message: "нет поля size",
      details: { attempt: 2 },
    });
    expect(record.stack).toContain("TypeError: нет поля size");
    // Строка журнала — ровно одна строка.
    expect(JSON.stringify(record)).not.toContain("\n");
  });

  it("пользователь из полей главнее пользователя запроса; пустые поля не пишутся", () => {
    const record = buildRecord({
      level: "warn",
      event: "agent.answer_unbilled",
      fields: { userId: "u2" },
      context: { requestId: "r1", userId: "u1" },
      now,
    });
    expect(record.userId).toBe("u2");
    expect(record.message).toBe("agent.answer_unbilled");
    expect(Object.keys(record)).not.toContain("stack");
    expect(Object.keys(record)).not.toContain("money");
    expect(Object.keys(record)).not.toContain("route");
  });

  it("не-Error ошибка — текстом", () => {
    expect(buildRecord({ level: "error", event: "x.y", error: "строка", now }).message).toBe("строка");
    expect(buildRecord({ level: "error", event: "x.y", error: { code: 5 }, now }).message).toBe('{"code":5}');
  });

  it("причина ошибки (cause) попадает в текст", () => {
    const error = new Error("запрос не прошёл", { cause: new Error("ECONNREFUSED 10.0.0.1:5432") });
    expect(buildRecord({ level: "error", event: "x.y", error, now }).message).toBe("запрос не прошёл ← ECONNREFUSED 10.0.0.1:5432");
  });

  it("длинный текст и стек обрезаются", () => {
    const error = new Error("a".repeat(5000));
    const record = buildRecord({ level: "error", event: "x.y", error, now });
    expect(record.message.length).toBeLessThanOrEqual(1000);
    expect(record.stack!.length).toBeLessThanOrEqual(4000);
  });

  it("поля с секретами, промптом и почтой в details отбрасываются целиком", () => {
    const record = buildRecord({
      level: "error",
      event: "x.y",
      fields: { details: { prompt: "кот в шляпе", apiKey: "k", password: "p", cookie: "c", email: "a@b.ru", token: "t", status: 502 } },
      now,
    });
    expect(record.details).toEqual({ status: 502 });
  });

  it("секреты вырезаются из текста ошибки и стека", () => {
    const error = new Error("POST https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ/sendMessage failed");
    error.stack = `Error: Authorization: Bearer sk-abcdef123456\n    at connect (postgres://inko:SuperSecret@db:5432/inko)`;
    const record = buildRecord({ level: "error", event: "x.y", error, now });
    const line = JSON.stringify(record);
    expect(line).not.toContain("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ");
    expect(line).not.toContain("sk-abcdef123456");
    expect(line).not.toContain("SuperSecret");
    expect(line).toContain("api.telegram.org/bot");
    expect(line).toContain("@db:5432");
  });
});

describe("ошибки запросов к базе", () => {
  it("без SQL и параметров: ни в тексте, ни в стеке — только сообщение и код причины", () => {
    const cause = Object.assign(new Error('null value in column "user_id" violates not-null constraint'), { code: "23502" });
    const error = new DrizzleQueryError('insert into "generations" ("prompt", "user_id") values ($1, $2)', ["рыжий кот в шляпе", null], cause);
    const record = buildRecord({ level: "error", event: "x.y", error, now });
    const line = JSON.stringify(record);
    expect(line).not.toContain("рыжий кот");
    expect(line).not.toContain("insert into");
    expect(record.code).toBe("23502");
    expect(record.message).toContain('violates not-null constraint');
    expect(record.stack).toMatch(/\n\s+at /);
  });

  it("запрос к базе в причине другой ошибки — тоже без параметров", () => {
    const inner = new DrizzleQueryError("select $1", ["секретный промпт"], new Error("connection terminated"));
    const record = buildRecord({ level: "error", event: "x.y", error: new Error("приём не удался", { cause: inner }), now });
    expect(JSON.stringify(record)).not.toContain("секретный промпт");
    expect(record.message).toContain("connection terminated");
  });

  it("стек любой ошибки начинается с очищенного текста, а не с исходного", () => {
    const error = new Error("token=abc12345 failed");
    const record = buildRecord({ level: "error", event: "x.y", error, now });
    expect(record.stack!.split("\n")[0]).toBe(`Error: ${record.message}`);
  });
});

describe("вырезание секретов", () => {
  it.each([
    ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ["token=abcd1234efgh", "abcd1234efgh"],
    ['{"api_key":"rw-123456"}', "rw-123456"],
    ["password: hunter2", "hunter2"],
    ["cookie=sid=s%3Aabcdef; other=1", "s%3Aabcdef"],
    ["secret=xyz789", "xyz789"],
    ["пишет ivan.petrov+test@mail.ru снова", "ivan.petrov+test@mail.ru"],
    ["https://user:pa55word@proxy.example.com:8080", "pa55word"],
    ["ключ 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c", "3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c"],
    ["Cookie: sid=a1; refresh=b2token", "b2token"],
    ["Cookie: sid=a1; refresh=b2token", "sid=a1"],
    ["set-cookie: refresh=r9x, Path=/", "r9x"],
    ['{"cookie":"sid=a1; refresh=b2"}', "refresh=b2"],
    ['password: "hunter 2"', "hunter 2"],
    ['{"authorization":"Bearer x1 y2"}', "y2"],
  ])("%s", (text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });

  it("обычный текст, uuid и пути не трогает", () => {
    const text = "generation 0198a3c2-7d4e-7f00-8a1b-2c3d4e5f6a7b: HTTP 502 at /app/server/generation/jobs.ts:204:9";
    expect(redact(text)).toBe(text);
    const stack = "at dispatch (file:///app/node_modules/.pnpm/hono@4.13.14/node_modules/hono/dist/compose.js:35:17)";
    expect(redact(stack)).toBe(stack);
  });
});
