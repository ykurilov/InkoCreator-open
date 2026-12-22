// Понятные причины ошибок для пользователя по коду.
// Исходное сообщение провайдера пользователю не показывается: оно в журнале и в generations.error_message.

/** Настройка сервиса, ключ, кредиты поставщика: клиент ничего не исправит, причина — в журнале сервера. */
const SERVICE_DOWN = "Сервис временно недоступен, кредиты вернулись";
const SERVICE_DOWN_CODES = new Set(["provider_unavailable", "provider_no_funds", "provider_misconfigured"]);
export const EXPIRED_CREDITS_NO_REFUND = "Срок партии кредитов уже истёк — сгоревшие кредиты не возвращаются";
export const EXPIRED_CREDITS_PARTIAL_REFUND = "Часть кредитов не вернулась — срок их партии уже истёк";

const MESSAGES: Record<string, string> = {
  content_rejected: "Модель отказалась выполнять это по своим правилам. Попробуйте изменить промпт",
  invalid_request: "Модель не приняла эти настройки. Попробуйте другие",
  provider_unavailable: SERVICE_DOWN,
  provider_no_funds: SERVICE_DOWN,
  provider_misconfigured: SERVICE_DOWN,
  model_unavailable: "Эта модель сейчас недоступна у сервиса генерации. Выберите другую",
  timeout: "Генерация не уложилась в срок",
  reference_rejected: "Модель не приняла загруженный файл. Замените его и запустите снова",
};

export function failureMessage(
  code: string,
  kind: "image" | "video" = "image",
  options?: { refunded?: number | null; partialExpired?: boolean },
): string {
  const base = MESSAGES[code] ?? (kind === "video" ? "Не удалось получить видео" : "Не удалось получить изображение");
  if (options?.refunded === 0) {
    if (SERVICE_DOWN_CODES.has(code)) return `Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`;
    return `${base}. ${EXPIRED_CREDITS_NO_REFUND}`;
  }
  if (options?.partialExpired) {
    if (SERVICE_DOWN_CODES.has(code)) return `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`;
    return `${base}. ${EXPIRED_CREDITS_PARTIAL_REFUND}`;
  }
  return base;
}

/** Сохранение правки «Редактора» не удалось: правку можно открыть и сохранить снова. */
export const EDIT_SAVE_FAILED = "Не получилось сохранить правку";

/**
 * Причина возврата разницы между резервом и фактической ценой (цена-потолок, server/generation/actual-cost.ts).
 * Не неудача: failureMessage к ней не применяется.
 */
export const ACTUAL_COST_REFUND = "actual_cost";
