import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchImage } from "@server/generation/accept";
import { TransientFetchError } from "@server/providers/patience";

// Скачивание картинки по ссылке из события провайдера: только адреса поставщика (ElevenLabs MCP), размер ограничен.

const PROVIDER_URL = "https://storage.googleapis.com/elevenlabs-assets/5614a4c5.webp";

function stubFetch(body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("скачивание картинки провайдера", () => {
  it("адрес поставщика — скачивает, без перенаправлений", async () => {
    const fetchMock = stubFetch(new Uint8Array([1, 2, 3]));
    expect([...(await fetchImage(PROVIDER_URL))]).toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: "error" }));
  });

  it("чужой хост, похожий хост и http — отказ без запроса в сеть", async () => {
    const fetchMock = stubFetch(new Uint8Array([1]));
    for (const url of [
      "https://example.com/a.webp",
      "https://elevenlabs.io.evil.com/a.webp",
      "https://evilelevenlabs.io/a.webp",
      "http://storage.googleapis.com/a.webp",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      await expect(fetchImage(url)).rejects.toThrow(/не с адреса поставщика/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("хосты поставщика задаёт его адаптер: адрес другого поставщика — отказ", async () => {
    const fetchMock = stubFetch(new Uint8Array([4, 5]));
    const pikaHost = /(^|\.)pika\.art$/;
    expect([...(await fetchImage("https://cdn.pika.art/a.webp", undefined, pikaHost))]).toEqual([4, 5]);
    await expect(fetchImage(PROVIDER_URL, undefined, pikaHost)).rejects.toThrow(/не с адреса поставщика/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("больше предела — отказ: по заголовку и по фактическим байтам", async () => {
    stubFetch(new Uint8Array(10), { "content-length": "10" });
    await expect(fetchImage(PROVIDER_URL, 5)).rejects.toThrow(/предел/);
    stubFetch(new Uint8Array(10));
    await expect(fetchImage(PROVIDER_URL, 5)).rejects.toThrow(/предел/);
  });

  it("длина известна — тело частями собирается в один буфер; короче или длиннее заявленного — ошибка", async () => {
    const parts = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])];
    const streamed = (chunks: Uint8Array[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(streamed(parts), { headers: { "content-length": "5" } })));
    expect([...(await fetchImage(PROVIDER_URL))]).toEqual([1, 2, 3, 4, 5]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(streamed(parts), { headers: { "content-length": "4" } })));
    await expect(fetchImage(PROVIDER_URL)).rejects.toThrow(/заявлен/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(streamed(parts), { headers: { "content-length": "7" } })));
    await expect(fetchImage(PROVIDER_URL)).rejects.toThrow(/заявлен/);
  });

  it("data: от подделки — без сети, с тем же пределом и ранней проверкой размера до Buffer.from", async () => {
    const fetchMock = stubFetch(new Uint8Array([1]));
    expect([...(await fetchImage("data:image/webp;base64,AQID"))]).toEqual([1, 2, 3]);
    // Ровно на границе maxBytes с base64-паддингом `=` должно проходить (5 байт = "AQIDBAU=").
    expect([...(await fetchImage("data:image/webp;base64,AQIDBAU=", 5))]).toEqual([1, 2, 3, 4, 5]);
    const fromSpy = vi.spyOn(Buffer, "from");
    try {
      await expect(fetchImage("data:image/webp;base64,AQIDBAUG", 5)).rejects.toThrow(/предел/);
      expect(fromSpy).not.toHaveBeenCalled();
    } finally {
      fromSpy.mockRestore();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("временные сбои — ошибка «повторить»: 404, 5xx, обрыв связи; 403, 400, предел и чужой адрес — без повтора", async () => {
    for (const status of [404, 500, 502, 503]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("нет", { status })));
      await expect(fetchImage(PROVIDER_URL)).rejects.toBeInstanceOf(TransientFetchError);
    }
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(fetchImage(PROVIDER_URL)).rejects.toBeInstanceOf(TransientFetchError);
    for (const status of [400, 403]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("нет", { status })));
      const error = await fetchImage(PROVIDER_URL).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TransientFetchError);
    }
    stubFetch(new Uint8Array(10), { "content-length": "10" });
    expect(await fetchImage(PROVIDER_URL, 5).catch((e: unknown) => e)).not.toBeInstanceOf(TransientFetchError);
    expect(await fetchImage("https://example.com/a.webp").catch((e: unknown) => e)).not.toBeInstanceOf(TransientFetchError);
  });
});
