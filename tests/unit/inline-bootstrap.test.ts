import { describe, expect, it } from "vitest";
import { takeInlineBootstrap } from "@/lib/inline-bootstrap";
import { INLINE_BOOTSTRAP_ID } from "@shared/inline-bootstrap";

// Стартовые данные, которые сервер вложил в страницу (server/http/studio-page.ts): берутся один раз, дальше — сеть.

type FakeNode = { textContent: string; remove(): void };

function fakeDocument(options: { json?: string; readyState?: DocumentReadyState } = {}) {
  let node: FakeNode | null = null;
  const listeners: Array<() => void> = [];
  const doc = {
    readyState: options.readyState ?? "complete",
    getElementById: (id: string) => (id === INLINE_BOOTSTRAP_ID ? node : null),
    addEventListener: (type: string, listener: () => void) => {
      if (type === "DOMContentLoaded") listeners.push(listener);
    },
  };
  const put = (json: string) => {
    node = { textContent: json, remove: () => (node = null) };
  };
  if (options.json !== undefined) put(options.json);
  return {
    doc: doc as unknown as Document,
    /** Остаток страницы дошёл: данные появились, разбор закончен. */
    finish(text?: string) {
      if (text !== undefined) put(text);
      doc.readyState = "interactive";
      for (const listener of listeners) listener();
    },
    present: () => node !== null,
  };
}

describe("стартовые данные из страницы", () => {
  it("есть в странице — отдаёт их и убирает из страницы", async () => {
    const page = fakeDocument({ json: '{"user":{"id":"u1"}}' });
    expect(await takeInlineBootstrap(page.doc)).toEqual({ user: { id: "u1" } });
    expect(page.present()).toBe(false);
  });

  it("второй раз — уже нет: повторный старт после входа идёт в сеть", async () => {
    const page = fakeDocument({ json: '{"user":{"id":"u1"}}' });
    await takeInlineBootstrap(page.doc);
    expect(await takeInlineBootstrap(page.doc)).toBeNull();
  });

  it("страница ещё грузится — ждёт её конца и берёт данные", async () => {
    const page = fakeDocument({ readyState: "loading" });
    const taken = takeInlineBootstrap(page.doc);
    page.finish('{"user":{"id":"u2"}}');
    expect(await taken).toEqual({ user: { id: "u2" } });
  });

  it("тег уже в странице, но текст дошёл не весь — ждёт конца разбора, а не читает обрывок", async () => {
    const page = fakeDocument({ readyState: "loading", json: '{"user":{"id"' });
    const taken = takeInlineBootstrap(page.doc);
    page.finish('{"user":{"id":"u3"}}');
    expect(await taken).toEqual({ user: { id: "u3" } });
  });

  it("страница догрузилась без данных (нет входа, сбой чтения) — null", async () => {
    const page = fakeDocument({ readyState: "loading" });
    const taken = takeInlineBootstrap(page.doc);
    page.finish();
    expect(await taken).toBeNull();
  });

  it("старт не успел к концу страницы — ключ, по которому его ответ отдаст /api/bootstrap", async () => {
    const page = fakeDocument({ json: '{"parkedStart":"k1"}' });
    expect(await takeInlineBootstrap(page.doc)).toEqual({ parkedStart: "k1" });
  });

  it("испорченные данные — null, а не исключение", async () => {
    const page = fakeDocument({ json: "{не json" });
    expect(await takeInlineBootstrap(page.doc)).toBeNull();
  });

  it("без документа (тесты, воркер) — null", async () => {
    expect(await takeInlineBootstrap(undefined)).toBeNull();
  });
});
