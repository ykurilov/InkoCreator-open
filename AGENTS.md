# InkoCreator

Открытая студия картинок и видео нейросетями. Бутиковый сервис: админ сам заводит клиентов и начисляет им кредиты. Тарифов, оплат и чата с агентом нет. Интерфейс только на русском.

## Установка из открытого репозитория

- На сервере Linux x86-64 используйте `bash install.sh` по README. Браузер Antidebot из каталога `browser/` входит в комплект. Для работы студии нужны все три сервиса Compose — `app`, `db`, `browser`.
- После установки проверьте `docker compose ps` и `docker compose exec -T app node scripts/check-browser.mjs`. При обновлении сохраняйте существующие ключи и тома. Прокси и вход в ElevenLabs настраивает владелец в «Наборах MCP».

## Стек

- Сервер: Hono на Node (tsx), PostgreSQL через Drizzle. Клиент: React 19, Vite, wouter, react-query. Пути: `@shared`, `@server`, `@/`.
- Пакеты — только pnpm, `pnpm-lock.yaml` коммитить.
- Дизайн — `@ykurilov/ds-react` и `@ykurilov/ds-tokens`.

## Устройство

- `server/access` — свой вход по почте и паролю (сессии в Postgres, защита от перебора, срок доступа и блокировка) и тестовый вход. Остальные модули знают только пользователя из `requireUser`/`requireAdmin`. Регистрации нет: клиентов заводит админ, первого админа — `ADMIN_EMAIL`/`ADMIN_PASSWORD` или `pnpm admin:create`.
- Поставщики — `server/providers`: ElevenLabs MCP через Antidebot и подделка `fake` (`IMAGE_PROVIDER=fake`) для разработки и тестов (без Runware, прямого API-ключа и вебхуков).
- Доступ к ElevenLabs хранится не в переменных окружения, а в MCP-наборах в базе (`server/key-sets`, шифр `APP_ENCRYPTION_KEY`). Клиент привязан к набору; генерация помнит свой набор, и фоновый цикл работает через него.
- Кредиты студии совпадают с кредитами ElevenLabs 1 к 1. Правки цен моделей в базе (`server/service-settings`). Клиент видит кредиты или эквивалент в выбранной валюте по заданному админом курсу.
- Кошелёк — кредиты со сроками (`server/credits`), админка — `server/admin` и `src/features/admin`.
- Схема базы — `server/db/schema.ts`; миграция — `pnpm db:generate`, применение — `pnpm db:migrate`.
- Настройки — только из переменных окружения, список в `.env.example`.

## Проверки

- `pnpm typecheck`, `pnpm test` (unit и integration), `pnpm test:e2e` (Playwright, Chrome for Testing).
- Мультиагентный аудит кода: `Claude` и `Fable` не использовать (остаются 7 аудиторов: Kimi, Codex Sol, Codex Astra, DeepSeek, Muse, Neon, Helium).
- Журнал ошибок — `docs/error-log.md`.
