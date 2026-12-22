import { expect, it } from "vitest";
import { displayCredits, moneyCredits } from "@shared/credit-display";

it("цены в долях цента и целые суммы без погрешности", () => {
  expect(displayCredits(29, { creditCurrency: "USD", creditScale: 0.001 })).toBe("$0,029");
  expect(displayCredits(29, { creditCurrency: "RUB", creditScale: 0.1 })).toMatch(/^2,90\s₽$/);
  expect(displayCredits(600_000, { creditCurrency: "EUR", creditScale: 0.001 })).toMatch(/^600,00\s€$/);
  expect(displayCredits(1, { creditCurrency: "EUR", creditScale: 0.000001 })).toMatch(/^0,000001\s€$/);
  expect(displayCredits(12, { creditScale: 2 })).toBe("12");
});

it("начисляет только целые кредиты без округления", () => {
  expect(moneyCredits("0,30", 0.1)).toBe(3);
  expect(moneyCredits("6 000.00", 0.001)).toBe(6_000_000);
  for (const input of ["1.01", "1.0000001", "2e3", "-1", "0"]) expect(moneyCredits(input, 0.1)).toBeNull();
});

it("точно переводит валюту в кредиты и обратно без округления цены одного кредита", () => {
  for (const [creditCurrency, rate, balance] of [
    ["RUB", 500, "1,00 ₽"],
    ["USD", 42500, "$1,00"],
    ["EUR", 44500, "1,00 €"],
  ] as const) {
    const creditScale = 1 / rate;
    expect(moneyCredits("1", creditScale)).toBe(rate);
    expect(moneyCredits("0,01", creditScale)).toBe(rate / 100);
    expect(moneyCredits("1000", creditScale)).toBe(rate * 1000);
    expect(displayCredits(rate, { creditCurrency, creditScale })).toBe(balance);
  }
});

it("Seedance 2.5 за 10 секунд в 1080p и остаток отображаются по 500 кредитов за рубль", () => {
  const rub = { creditCurrency: "RUB", creditScale: 1 / 500 } as const;
  expect(displayCredits(62660, rub)).toMatch(/^125,32\s₽$/);
  expect(displayCredits(89079, rub)).toMatch(/^178,158\s₽$/);
  expect(moneyCredits("125,32", rub.creditScale)).toBe(62660);
});
