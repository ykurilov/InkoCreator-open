import { createContext, useContext } from "react";
import { displayCredits, type CreditDisplay } from "@shared/credit-display";
import { CoinsIcon } from "@phosphor-icons/react";
import { Icon, MonoNum } from "@ykurilov/ds-react";
import { useQuery } from "@tanstack/react-query";
import type { ExpiringCreditsDto } from "@shared/api/credits";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { useExpiringCredits } from "@/lib/wallet";

export const CreditScale = createContext<CreditDisplay>({});
export const useCreditScale = () => useContext(CreditScale);

export const formatCredits = displayCredits;

export function Credits({ value, size = 14, className, upTo }: { value: number; size?: number; className?: string; upTo?: boolean }) {
  const scale = useCreditScale();
  const groups = formatCredits(value, scale)
    .split(/[\s\u00A0\u202F]/)
    .map((group, index) => (index === 0 ? group : [<span key={index} className="credits__gap">{"\u202F"}</span>, group]));
  return (
    <span className={className ? `credits ${className}` : "credits"}>
      {upTo && <span className="credits__up-to">до</span>}
      {!scale.creditCurrency && <Icon icon={CoinsIcon} size={size} label="Кредиты" />}
      <MonoNum>{groups}</MonoNum>
    </span>
  );
}

const useBalance = () =>
  useQuery({ queryKey: queryKeys.balance, queryFn: async () => (await fetchBootstrap()).balance, staleTime: Infinity }).data;

export function expiringNote(expiring: ExpiringCreditsDto | undefined, scale: CreditDisplay = {}): string | null {
  if (!expiring || expiring.amount <= 0 || !expiring.expiresAt) return null;
  const date = new Date(expiring.expiresAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  return `Из них со сроком ${formatCredits(expiring.amount, scale)}, ближайшее сгорание ${date}`;
}

const balanceLabel = (balance: number, note: string | null, scale: CreditDisplay) =>
  `Баланс ${formatCredits(balance, scale)}${scale.creditCurrency ? "" : " кредитов"}${note ? ". " + note : ""}`;

export function BalanceChip() {
  const balance = useBalance();
  const scale = useCreditScale();
  const note = expiringNote(useExpiringCredits(), scale);
  if (balance === undefined) return null;
  const label = balanceLabel(balance, note, scale);
  return <span className="balance" data-testid="balance" aria-label={label} title={label}><Credits value={balance} size={16} /></span>;
}

export function MenuBalance() {
  const balance = useBalance();
  const scale = useCreditScale();
  const note = expiringNote(useExpiringCredits(), scale);
  if (balance === undefined) return null;
  return (
    <div className="menu-balance" data-testid="menu-balance" aria-label={balanceLabel(balance, note, scale)}>
      <span className="menu-balance__label">Баланс</span>
      <Credits value={balance} size={16} />
      {note && <span className="menu-balance__daily" aria-hidden="true">{note}</span>}
    </div>
  );
}
