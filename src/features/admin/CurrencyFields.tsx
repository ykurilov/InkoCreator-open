import { Select, TextField } from "@ykurilov/ds-react";
import { currencies, currencySymbol, displayCredits, type Currency } from "@shared/credit-display";
import { parseCreditScale } from "./markup";

export const currencyNames = { RUB: "Рубли ₽", USD: "Доллары $", EUR: "Евро €" };

const defaultRates: Record<Currency, string> = { RUB: "500", USD: "42500", EUR: "44500" };

export function defaultCreditRate(currency: Currency | "") {
  return currency ? defaultRates[currency] : "";
}

export function CurrencyFields({ currency, rate, savedScale, changeCurrency, changeRate, showErrors, balance }: {
  currency: Currency | ""; rate: string; savedScale?: number | null; changeCurrency(value: Currency | ""): void; changeRate(value: string): void;
  showErrors: boolean; balance?: number;
}) {
  const parsed = parseCreditScale(rate, savedScale);
  const preview = currency && parsed.ok && parsed.value && balance !== undefined
    ? displayCredits(balance, { creditCurrency: currency, creditScale: parsed.value }) : null;
  return (
    <div className="flex flex-col gap-2">
      <Select label="Валюта клиента" value={currency} onChange={(e) => changeCurrency(e.target.value as Currency | "")}>
        <option value="">Кредиты</option>
        {currencies.map((code) => <option key={code} value={code}>{currencyNames[code]}</option>)}
      </Select>
      {currency && <TextField label={`Кредитов за 1 ${currencySymbol(currency)}`} inputMode="decimal"
        value={rate} onChange={(e) => changeRate(e.target.value)}
        hint={preview ? `Клиент увидит ${preview}. По этому курсу показываются и цены, и история.` : "По этому курсу рассчитываются баланс и цены клиента."}
        error={!showErrors ? undefined : !parsed.ok ? parsed.error : !parsed.value ? "Укажите курс кредитов" : undefined} />}
    </div>
  );
}
