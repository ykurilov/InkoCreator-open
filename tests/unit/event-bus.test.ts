import { describe, expect, it, vi } from "vitest";
import { createMemoryEventBus } from "@server/events/bus";
import { createEventHub } from "@server/events/stream";

describe("шина событий в памяти", () => {
  it("доставляет событие только подписчикам этого пользователя", () => {
    const bus = createMemoryEventBus();
    const mine = vi.fn();
    const other = vi.fn();
    bus.subscribe("u1", mine);
    bus.subscribe("u2", other);
    bus.publish("u1", { type: "balance", data: { balance: 10, reason: "grant", expiring: { amount: 0, expiresAt: null } } });
    expect(mine).toHaveBeenCalledWith({ type: "balance", data: { balance: 10, reason: "grant", expiring: { amount: 0, expiresAt: null } } });
    expect(other).not.toHaveBeenCalled();
  });

  it("доставляет всем вкладкам пользователя и перестаёт после отписки", () => {
    const bus = createMemoryEventBus();
    const tabA = vi.fn();
    const tabB = vi.fn();
    const stopA = bus.subscribe("u1", tabA);
    bus.subscribe("u1", tabB);
    bus.publish("u1", { type: "resync", data: {} });
    stopA();
    bus.publish("u1", { type: "resync", data: {} });
    expect(tabA).toHaveBeenCalledTimes(1);
    expect(tabB).toHaveBeenCalledTimes(2);
  });

  it("ошибка одного подписчика не мешает другим", () => {
    const bus = createMemoryEventBus();
    const good = vi.fn();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    bus.subscribe("u1", () => {
      throw new Error("boom");
    });
    bus.subscribe("u1", good);
    bus.publish("u1", { type: "resync", data: {} });
    expect(good).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("createEventHub вытесняет неактивные журналы пользователей сверх лимита и шлёт resync при их возвращении", () => {
    const bus = createMemoryEventBus();
    const hub = createEventHub(bus, 1_000, 2);
    const noop = () => ({ send() {}, close() {} });

    const u1Conn = noop();
    hub.attach("u1", undefined, u1Conn);
    bus.publish("u1", { type: "balance", data: { balance: 1, reason: "grant", expiring: { amount: 0, expiresAt: null } } });
    const u1Seen = hub.lastIdOf("u1");
    hub.detach("u1", u1Conn);

    // Активные u2 и u3 вытесняют неактивного u1.
    const u2Conn = noop();
    hub.attach("u2", undefined, u2Conn);
    bus.publish("u3", { type: "balance", data: { balance: 3, reason: "grant", expiring: { amount: 0, expiresAt: null } } });

    // Вытесненный u1 при возвращении со старым lastEventId получает resync, а подключённый u2 не вытеснен.
    const backlog = hub.attach("u1", u1Seen, noop());
    expect(backlog).toEqual({ resyncId: expect.any(Number) });
    hub.closeAll();
  });
});
