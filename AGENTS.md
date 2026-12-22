# InkoCreator

Открытая студия картинок и видео нейросетями. Бутиковый сервис: админ сам заводит клиентов и начисляет им кредиты. Тарифов, оплат и чата с агентом нет. Интерфейс только на русском.

## Стек

- Сервер: Hono на Node (tsx), PostgreSQL через Drizzle. Клиент: React 19, Vite, wouter, react-query. Пути: `@shared`, `@server`, `@/`.
- Пакеты — только pnpm, `pnpm-lock.yaml` коммитить.
- Дизайн — `@ykurilov/ds-react` и `@ykurilov/ds-tokens`.

## Устройство

- `server/access` — свой вход по почте и паролю (сессии в Postgres, защита от перебора, срок доступа и блокировка) и тестовый вход. Остальные модули знают только пользователя из `requireUser`/`requireAdmin`. Регистрации нет: клиентов заводит админ, первого админа — `ADMIN_EMAIL`/`ADMIN_PASSWORD` или `pnpm admin:create`.
- Поставщики — `server/providers`: ElevenLabs MCP через Antidebot и подделка `fake` (`IMAGE_PROVIDER=fake`) для разработки и тестов (без Runware, прямого API-ключа и вебхуков).
- Доступ к ElevenLabs хранится не в переменных окружения, а в MCP-наборах в базе (`server/key-sets`, шифр `APP_ENCRYPTION_KEY`). Клиент привязан к набору; генерация помнит свой набор, и фоновый цикл работает через него.
- Кредиты студии считаются как `кредиты ElevenLabs × 0,1 × наценка`, без привязки к долларам. Общая наценка и правки цен ElevenLabs — в базе (`server/service-settings`); у клиента может быть своя наценка.
- Кошелёк — кредиты со сроками (`server/credits`), админка — `server/admin` и `src/features/admin`.
- Схема базы — `server/db/schema.ts`; миграция — `pnpm db:generate`, применение — `pnpm db:migrate`.
- Настройки — только из переменных окружения, список в `.env.example`.

## Проверки

- `pnpm typecheck`, `pnpm test` (unit и integration), `pnpm test:e2e` (Playwright, Chrome for Testing).
- Мультиагентный аудит кода: `Claude` и `Fable` не использовать (остаются 7 аудиторов: Kimi, Codex Sol, Codex Astra, DeepSeek, Muse, Neon, Helium).
- Журнал ошибок — `docs/error-log.md`.
