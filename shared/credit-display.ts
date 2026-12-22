export const currencies = ["RUB", "USD", "EUR"] as const;
export type Currency = typeof currencies[number];
export type CreditDisplay = { creditCurrency?: Currency | null; creditScale?: number | null };
export const currencySymbol = (currency: Currency) => currency === "RUB" ? "₽" : currency === "USD" ? "$" : "€";
export const MAX_RATE = 1_000_000;

// Суммы переводим в миллионные доли валюты до умножения и деления.
const precision = 1_000_000n;
const micros = (rate: number) => BigInt(Math.round(rate * Number(precision)));

// creditScale остаётся ценой кредита для совместимости с ранее сохранёнными счетами.
export function creditsPerUnit(scale: number): number {
  return Number((1 / scale).toFixed(6));
}

const isDecimalPrice = (scale: number) => Number(scale.toFixed(6)) === scale;
export function validCreditScale(scale: number) {
  return isDecimalPrice(scale) || 1 / creditsPerUnit(scale) === scale;
}

// Считаем точной дробью: 1 / 42500 нельзя округлять до расчёта всей суммы.
function priceFraction(scale: number): [bigint, bigint] {
  if (isDecimalPrice(scale)) return [micros(scale), precision];
  return [precision, micros(creditsPerUnit(scale))];
}

export function moneyCredits(text: string, rate: number): number | null {
  const value = text.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d{1,16}(?:\.\d{1,6})?$/.test(value) || !Number.isFinite(rate) || rate <= 0) return null;
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole!) * precision + BigInt(fraction.padEnd(6, "0"));
  const [numerator, denominator] = priceFraction(rate);
  const total = amount * denominator;
  const unit = precision * numerator;
  if (!unit || amount <= 0n || total % unit !== 0n) return null;
  const credits = Number(total / unit);
  return Number.isSafeInteger(credits) ? credits : null;
}

export function displayCredits(value: number, display: CreditDisplay = {}): string {
  const { creditCurrency, creditScale } = display;
  const rate = creditScale ?? 1;
  if (!creditCurrency) return value.toLocaleString("ru-RU");
  const [numerator, denominator] = priceFraction(rate);
  const amount = (BigInt(Math.abs(value)) * numerator * precision + denominator / 2n) / denominator;
  const fraction = (amount % precision).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  const number = (amount / precision).toLocaleString("ru-RU") + "," + fraction;
  return (value < 0 ? "−" : "") + (creditCurrency === "USD" ? "$" + number : number + " " + currencySymbol(creditCurrency));
}
