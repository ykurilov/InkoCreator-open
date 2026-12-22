import { CoinsIcon } from "@phosphor-icons/react";
import { Icon, MonoNum } from "@ykurilov/ds-react";
import { useQuery } from "@tanstack/react-query";
import type { ExpiringCreditsDto } from "@shared/api/credits";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { useExpiringCredits } from "@/lib/wallet";

export const formatCredits = (value: number) => value.toLocaleString("ru-RU");

export function Credits({ value, size = 14, className, upTo }: { value: number; size?: number; className?: string; upTo?: boolean }) {
  const groups = formatCredits(value)
    .split(/[\s\u00A0\u202F]/)
    .map((group, index) => (index === 0 ? group : [<span key={index} className="credits__gap">{"\u202F"}</span>, group]));
  return (
    <span className={className ? `credits ${className}` : "credits"}>
      {upTo && <span className="credits__up-to">до</span>}
      <Icon icon={CoinsIcon} size={size} label="Кредиты" />
      <MonoNum>{groups}</MonoNum>
    </span>
  );
}

const useBalance = () =>
  useQuery({ queryKey: queryKeys.balance, queryFn: async () => (await fetchBootstrap()).balance, staleTime: Infinity }).data;

export function expiringNote(expiring: ExpiringCreditsDto | undefined): string | null {
  if (!expiring || expiring.amount <= 0 || !expiring.expiresAt) return null;
  const date = new Date(expiring.expiresAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  return `Из них со сроком ${formatCredits(expiring.amount)}, сгорят ${date}`;
}

const balanceLabel = (balance: number, note: string | null) =>
  note ? `Баланс ${formatCredits(balance)} кредитов. ${note}` : `Баланс ${formatCredits(balance)} кредитов`;

export function BalanceChip() {
  const balance = useBalance();
  const note = expiringNote(useExpiringCredits());
  if (balance === undefined) return null;
  const label = balanceLabel(balance, note);
  return <span className="balance" data-testid="balance" aria-label={label} title={label}><Credits value={balance} size={16} /></span>;
}

export function MenuBalance() {
  const balance = useBalance();
  const note = expiringNote(useExpiringCredits());
  if (balance === undefined) return null;
  return (
    <div className="menu-balance" data-testid="menu-balance" aria-label={balanceLabel(balance, note)}>
      <span className="menu-balance__label">Баланс</span>
      <Credits value={balance} size={16} />
      {note && <span className="menu-balance__daily" aria-hidden="true">{note}</span>}
    </div>
  );
}
