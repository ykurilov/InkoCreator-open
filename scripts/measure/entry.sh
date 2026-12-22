#!/usr/bin/env bash
# Замер входа (scripts/measure/entry.ts) на собранном клиенте: собрать, поднять сервер браузерных тестов, замерить.
# Запуск: MEASURE_LABEL=до bash scripts/measure/entry.sh  (MEASURE_RUNS — по желанию).
set -euo pipefail
PORT=${PORT:-3210}
export MEASURE_BASE="http://127.0.0.1:$PORT"
label=${MEASURE_LABEL:-замер}
mkdir -p tmp
pnpm build > "tmp/build-entry-$label.log" 2>&1
PORT=$PORT HOST=127.0.0.1 npx tsx scripts/e2e-server.ts > "tmp/server-entry-$label.log" 2>&1 &
server=$!
# Мягкая остановка сервера ждёт закрытия соединений до 10 минут: даём 20 секунд (тестовая база успевает удалиться), потом гасим.
tree() { echo "$1"; for child in $(pgrep -P "$1"); do tree "$child"; done; }
stop_server() {
  local pids
  pids=$(tree "$server")
  kill $pids 2>/dev/null || true
  for _ in $(seq 20); do
    local alive=""
    for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [ -z "$alive" ] && return 0
    sleep 1
  done
  kill -9 $pids 2>/dev/null || true
}
trap stop_server EXIT
until curl -sf "$MEASURE_BASE/api/health" > /dev/null; do
  kill -0 $server 2>/dev/null || { echo "сервер упал"; tail -30 "tmp/server-entry-$label.log"; exit 1; }
  sleep 1
done
MEASURE_SERVER_RUN="run$(date +%s)" MEASURE_LABEL=$label npx tsx scripts/measure/entry.ts
