import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { clientAddressOf } from "@server/http/client-address";

// Адрес клиента для пределов: заголовкам прокси верим только при TRUST_PROXY, иначе — адрес сокета.

async function addressOf(trustProxy: boolean, headers: Record<string, string>, remoteAddress?: string) {
  const app = new Hono();
  app.get("/", (c) => c.text(clientAddressOf(c, { trustProxy })));
  const env = remoteAddress ? { incoming: { socket: { remoteAddress } } } : undefined;
  return (await app.request("/", { headers }, env)).text();
}

describe("clientAddressOf", () => {
  it("без доверия к прокси — адрес сокета, X-Real-IP и X-Forwarded-For не в счёт", async () => {
    expect(await addressOf(false, { "x-real-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" }, "10.0.0.5")).toBe("10.0.0.5");
  });

  it("с доверием к прокси — X-Real-IP, который ставит Nginx", async () => {
    expect(await addressOf(true, { "x-real-ip": "1.1.1.1" }, "127.0.0.1")).toBe("1.1.1.1");
  });

  it("с доверием, но без заголовка — адрес сокета", async () => {
    expect(await addressOf(true, {}, "10.0.0.6")).toBe("10.0.0.6");
  });

  it("разные клиенты без заголовков — разные адреса, а не общий «local»", async () => {
    const first = await addressOf(false, {}, "10.0.0.7");
    const second = await addressOf(false, {}, "10.0.0.8");
    expect(first).not.toBe(second);
    expect(first).not.toBe("local");
  });
});
