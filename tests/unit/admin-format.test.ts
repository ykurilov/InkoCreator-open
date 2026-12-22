import { describe, expect, it } from "vitest";
import { buildInviteText, datePresetValue, formatDay, formatExpiringSummary } from "@/features/admin/format";

describe("formatExpiringSummary", () => {
  it("возвращает null, если срочных кредитов нет", () => {
    expect(formatExpiringSummary(0, "2026-05-01T23:59:59.000Z")).toBeNull();
    expect(formatExpiringSummary(-10, "2026-05-01T23:59:59.000Z")).toBeNull();
  });

  it("честно разделяет сумму всех срочных партий и ближайшую дату сгорания", () => {
    const iso = "2026-05-15T12:00:00.000Z";
    const summary = formatExpiringSummary(15000, iso);
    expect(summary).toMatch(/^со сроком 15\s000 · ближайшее /);
    expect(summary).toContain(formatDay(iso));
  });

  it("без даты показывает только сумму срочных кредитов", () => {
    expect(formatExpiringSummary(250, null)).toBe("со сроком 250");
  });
});

describe("datePresetValue", () => {
  it("считает +7 дн., +30 дн. и конец месяца с учётом перехода через месяц и год", () => {
    const now = new Date(2026, 11, 28); // 28 декабря 2026
    expect(datePresetValue("+7d", now)).toBe("2027-01-04");
    expect(datePresetValue("+30d", now)).toBe("2027-01-27");
    expect(datePresetValue("eom", now)).toBe("2026-12-31");
  });

  it("корректно считает конец февраля в обычный и високосный год", () => {
    expect(datePresetValue("eom", new Date(2026, 1, 10))).toBe("2026-02-28");
    expect(datePresetValue("eom", new Date(2028, 1, 10))).toBe("2028-02-29");
  });
});

describe("buildInviteText", () => {
  it("собирает приглашение с адресом входа, почтой и паролем без адреса админки", () => {
    const text = buildInviteText({
      origin: "https://studio.example.com/",
      email: "  client@example.com ",
      password: "secret-password-12",
    });
    expect(text).toBe([
      "Вход: https://studio.example.com",
      "Почта: client@example.com",
      "Пароль: secret-password-12",
    ].join("\n"));
    expect(text).not.toContain("/admin");
  });

  it("добавляет кредиты и срок доступа, только если они заданы", () => {
    const iso = "2026-06-30T12:00:00.000Z";
    const text = buildInviteText({
      origin: "https://studio.example.com",
      email: "client@example.com",
      password: "secret-password-12",
      credits: 2500,
      accessUntil: iso,
    });
    expect(text).toContain("Вход: https://studio.example.com");
    expect(text).toContain("Почта: client@example.com");
    expect(text).toContain("Пароль: secret-password-12");
    expect(text).toMatch(/Кредиты: 2\s500/);
    expect(text).toContain(`Доступ до: ${formatDay(iso)}`);
  });

  it("не добавляет строку кредитов при 0", () => {
    const text = buildInviteText({
      origin: "https://studio.example.com",
      email: "client@example.com",
      password: "secret-password-12",
      credits: 0,
      accessUntil: null,
    });
    expect(text).not.toContain("Кредиты:");
    expect(text).not.toContain("Доступ до:");
  });
});
