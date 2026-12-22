import { describe, expect, it } from "vitest";
import { noveltyLabel } from "@/features/admin/format";

describe("noveltyLabel", () => {
  const now = new Date("2026-11-16T12:00:00Z");
  it("только что отмечена — ещё 14 дн.", () => {
    expect(noveltyLabel("2026-11-30T12:00:00Z", now)).toBe("Новое · ещё 14 дн.");
  });
  it("неполный день считается целым", () => {
    expect(noveltyLabel("2026-11-17T01:00:00Z", now)).toBe("Новое · ещё 1 дн.");
  });
  it("срок прошёл — «Срок вышел»", () => {
    expect(noveltyLabel("2026-11-16T12:00:00Z", now)).toBe("Срок вышел");
    expect(noveltyLabel("2026-11-01T00:00:00Z", now)).toBe("Срок вышел");
  });
});
