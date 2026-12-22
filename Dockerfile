# Образ приложения: сборка клиента, модель выделения неба, запуск сервера. Миграции база получает при старте.
FROM node:22-bookworm-slim

# ffmpeg нужен для обработки видео (превью, первый и последний кадр).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN node scripts/fetch-mask-models.mjs && pnpm build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "start"]
