/** id тега, в котором страница студии несёт стартовый ответ (server/http/studio-page.ts → src/lib/inline-bootstrap.ts). */
export const INLINE_BOOTSTRAP_ID = "yk-bootstrap";

/** Вместо стартового ответа в теге — ключ старта, который не успел к концу страницы: клиент забирает его через /api/bootstrap?start=. */
export const PARKED_START_KEY = "parkedStart";
