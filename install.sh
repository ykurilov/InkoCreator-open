#!/usr/bin/env bash
# Запускать из копии публичного репозитория на сервере Linux x86-64.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
if [[ $(docker info --format '{{.OSType}}/{{.Architecture}}') != linux/x86_64 && $(docker info --format '{{.OSType}}/{{.Architecture}}') != linux/amd64 ]]; then
  echo 'Для серверного Chromium требуется Docker на Linux x86-64.' >&2
  exit 1
fi
docker compose version >/dev/null
test -f browser/Dockerfile || { echo 'Нет browser/Dockerfile. Скачайте полный InkoCreator-open.' >&2; exit 1; }
python3 scripts/init-compose-env.py
docker compose config -q
docker compose up -d --build --wait --wait-timeout 180
docker compose exec -T app node scripts/check-browser.mjs
echo 'Студия и браузер запущены. Для создания первого администратора используйте docker compose exec app pnpm admin:create -- --email admin@example.com со своей почтой.'
