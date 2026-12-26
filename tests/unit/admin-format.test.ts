import { describe, expect, it } from "vitest";
import { hasMcpAccess } from "@shared/api/common";
import { accessAfterHours, accessEndFields, accessEndIso, accessZone, formatDate, buildInviteText, datePresetValue, formatDay, formatExpiringSummary, resolveProfileDraft } from "@/features/admin/format";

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

describe("окончание доступа", () => {
  it("бессрочный доступ и 23:59 при выборе даты", () => {
    const blank = accessEndFields(null);
    expect(accessEndIso(blank)).toBeNull();
    expect(accessEndIso({ ...blank, date: "2027-01-05" })).toBe(new Date(2027, 0, 5, 23, 59).toISOString());
    expect(accessEndIso({ date: "2027-01-05", time: "" })).toBeNull();
  });

  it("сохраняет часы и минуты, включая полночь, в местном времени", () => {
    for (const time of ["00:00", "09:07", "23:59"]) {
      const input = { date: "2027-01-05", time };
      const iso = accessEndIso(input);
      expect(accessEndFields(iso)).toEqual({ ...input, exactIso: iso! });
    }
  });

  it("срок на три часа переходит на следующий день и сохраняет точный exactIso", () => {
    const now = new Date(2026, 11, 31, 22, 15);
    const end = accessAfterHours(3, now);
    const expectedIso = new Date(2027, 0, 1, 1, 15).toISOString();
    expect(end).toEqual({ date: "2027-01-01", time: "01:15", exactIso: expectedIso });
    expect(accessEndIso(end)).toBe(expectedIso);
  });

  it("accessEndIso отдаёт exactIso без перепарсинга при неоднозначном часе DST", () => {
    // Даже если локальное время date+time указывает на первое наступление часа, exactIso сохраняет точный момент.
    const secondOccurrence = "2026-10-25T01:30:00.000Z";
    expect(accessEndIso({ date: "2026-10-25", time: "02:30", exactIso: secondOccurrence })).toBe(secondOccurrence);
    // При ручном редактировании без exactIso парсит локальные date+time.
    expect(accessEndIso({ date: "2027-01-05", time: "14:00" })).toBe(new Date(2027, 0, 5, 14, 0).toISOString());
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
    expect(text).toContain(`Доступ до: ${formatDate(iso)} (${accessZone(iso)})`);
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

describe("resolveProfileDraft", () => {
  it("показывает свежие значения нетронутых полей и включает в PATCH только отредактированные поля", () => {
    const staleUser = { role: "user" as const, name: "Старое", keySetId: "set-a", creditCurrency: "RUB" as const, creditScale: 0.002, mcpEnabled: false };
    const freshUser = { role: "user" as const, name: "Старое", keySetId: "set-b", creditCurrency: "EUR" as const, creditScale: 0.5, mcpEnabled: true };

    // Админ редактировал только имя поверх устаревшего кэша, затем пришёл свежий user.
    const resolved = resolveProfileDraft(freshUser, { name: "Новое имя" });
    expect(resolved.name).toBe("Новое имя");
    expect(resolved.keySetId).toBe("set-b");
    expect(resolved.currency).toBe("EUR");
    expect(resolved.scaleInput).toBe("2");
    expect(resolved.mcpEnabled).toBe(true);
    expect(resolved.changes).toEqual({ name: "Новое имя" });
    expect(resolved.changed).toBe(true);
    expect(resolved.rateValid).toBe(true);

    // Если админ сменил только валюту/курс — старое имя, набор и mcpEnabled не отправляются.
    const rateOnly = resolveProfileDraft(staleUser, { currency: "USD", scaleInput: "100" });
    expect(rateOnly.changes).toEqual({ creditCurrency: "USD", creditScale: 0.01 });
  });

  it("учитывает mcpEnabled для клиента и не формирует изменений по mcpEnabled для админа", () => {
    const client = { role: "user" as const, name: "Иван", keySetId: null, creditCurrency: null, creditScale: null, mcpEnabled: false };

    const enabled = resolveProfileDraft(client, { mcpEnabled: true });
    expect(enabled.mcpEnabled).toBe(true);
    expect(enabled.changes).toEqual({ mcpEnabled: true });
    expect(enabled.changed).toBe(true);

    const same = resolveProfileDraft(client, { mcpEnabled: false });
    expect(same.mcpEnabled).toBe(false);
    expect(same.changes).toEqual({});
    expect(same.changed).toBe(false);

    const disabled = resolveProfileDraft({ ...client, mcpEnabled: true }, { mcpEnabled: false });
    expect(disabled.mcpEnabled).toBe(false);
    expect(disabled.changes).toEqual({ mcpEnabled: false });
    expect(disabled.changed).toBe(true);

    const admin = { role: "admin" as const, name: "Админ", keySetId: null, creditCurrency: null, creditScale: null, mcpEnabled: false };
    const adminTouched = resolveProfileDraft(admin, { mcpEnabled: false });
    expect(adminTouched.mcpEnabled).toBe(true);
    expect(adminTouched.changes).toEqual({});
    expect(adminTouched.changed).toBe(false);

    const adminEnableAttempt = resolveProfileDraft(admin, { mcpEnabled: true });
    expect(adminEnableAttempt.changes).toEqual({});
    expect(adminEnableAttempt.changed).toBe(false);
  });
});

describe("hasMcpAccess", () => {
  it("всегда разрешает админам и проверяет mcpEnabled у клиентов", () => {
    expect(hasMcpAccess({ role: "admin", mcpEnabled: false })).toBe(true);
    expect(hasMcpAccess({ role: "admin" })).toBe(true);
    expect(hasMcpAccess({ role: "user", mcpEnabled: true })).toBe(true);
    expect(hasMcpAccess({ role: "user", mcpEnabled: false })).toBe(false);
    expect(hasMcpAccess({ role: "user" })).toBe(false);
  });
});
