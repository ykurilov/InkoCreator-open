// Без схем и зависимостей: стартовый код студии берёт отсюда, не втягивая zod.

/** Причины отказа человеку — отдельными фразами: «Первое. Второе», а не «Первое Второе». */
export const joinReasons = (messages: string[]) =>
  messages.map((message, index) => (index < messages.length - 1 && !/[.!?…]$/.test(message) ? `${message}.` : message)).join(" ");
