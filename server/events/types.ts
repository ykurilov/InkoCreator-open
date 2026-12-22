import type { WalletDto } from "@shared/api/credits";
import type { FeedItem } from "@shared/api/feed";

// Живые события
export type GenerationEventData = {
  id: string;
  status: "queued" | "submitting" | "running" | "completed" | "partial" | "failed";
  refunded: number;
  error: { code: string; message: string } | null;
};

/** Кошелёк после изменения; expire — сгорела партия кредитов со сроком. */
export type BalanceEventData = WalletDto & {
  reason: "charge" | "refund" | "grant" | "debit" | "expire";
};

export type AppEvent =
  /** clientId — только у новой карточки запуска: по нему вкладка-запускатель узнаёт свою карточку до ответа. */
  | { type: "result"; data: FeedItem & { clientId?: string } }
  | { type: "result-deleted"; data: { id: string } }
  /** «Вернуть»: в отличие от `result`, возвращает карточку и туда, где её удалили. */
  | { type: "result-restored"; data: FeedItem }
  | { type: "generation"; data: GenerationEventData }
  | { type: "balance"; data: BalanceEventData }
  | { type: "resync"; data: Record<string, never> }
  /** Каталог, цены или набор ключей человека изменились (админка): вкладка перечитывает каталог. */
  | { type: "catalog"; data: Record<string, never> }
  /**
   * Только внутри сервера, вкладкам не уходит: открытые потоки человека закрываются и при переподключении заново
   * проходят проверку входа. `onlySession` — закрыть поток одной сессии (выход), `exceptSession` — все, кроме неё
   * (смена своего пароля). Сессия — её отпечаток (sessions.id). Без полей — все потоки.
   */
  | { type: "signed-out"; data: { onlySession?: string; exceptSession?: string } };

export type AppEventType = AppEvent["type"];
