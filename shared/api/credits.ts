// Баланс для клиента: стартовый ответ, GET /api/balance, событие balance.

/** Кредиты со сроком внутри баланса: сколько их и когда сгорят ближайшие (ISO); null — их нет. */
export type ExpiringCreditsDto = { amount: number; expiresAt: string | null };

/** GET /api/balance. `balance` — все кредиты: бессрочные и со сроком. Тратится весь баланс, сначала — кредиты со сроком. */
export type WalletDto = {
  balance: number;
  expiring: ExpiringCreditsDto;
};

/** Строка истории кредитов для самого человека (GET /api/credits/history): без служебных полей админки. */
export type CreditHistoryItemDto = {
  id: string;
  /** Понятное название по-русски. */
  title: string;
  /** Пояснение под названием (причина возврата, срок партии); null — нет. */
  note: string | null;
  /** Со знаком: плюс — пришло, минус — ушло. */
  amount: number;
  createdAt: string;
};
export type CreditHistoryPageDto = { items: CreditHistoryItemDto[]; nextCursor: string | null };
