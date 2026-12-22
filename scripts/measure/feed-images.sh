#!/usr/bin/env bash
# Замер ленты до и после на одной машине и одинаковых данных: собрать, поднять сервер браузерных тестов, замерить;
# затем откатить правки клиента патчем (MEASURE_BEFORE_PATCH, обратным применением) и замерить снова.
# Варианты для сравнения — MEASURE_VARIANTS="метка=патч метка2=патч2": каждый применяется поверх, замеряется и снимается.
# Запуск: bash scripts/measure/feed-images.sh  (MEASURE_RUNS, MEASURE_BEFORE_PATCH, MEASURE_VARIANTS — по желанию).
set -euo pipefail
PORT=${PORT:-3210}
export MEASURE_BASE="http://127.0.0.1:$PORT"

measure() {
  local label=$1
  pnpm build > "tmp/build-$label.log" 2>&1
  trash tmp/e2e-files 2>/dev/null || rm -r tmp/e2e-files 2>/dev/null || true
  PORT=$PORT HOST=127.0.0.1 npx tsx scripts/e2e-server.ts > "tmp/server-$label.log" 2>&1 &
  local server=$!
  until curl -sf "$MEASURE_BASE/api/health" > /dev/null; do
    kill -0 $server 2>/dev/null || { echo "сервер упал"; tail -30 "tmp/server-$label.log"; exit 1; }
    sleep 1
  done
  # MEASURE_MODES="slow:cold fast:cold fast:warm" — несколько режимов сети и кэша на одном сервере и одних данных.
  local server_run="run$(date +%s)"
  for mode in ${MEASURE_MODES:-slow:cold}; do
    MEASURE_SERVER_RUN=$server_run MEASURE_NETWORK=${mode%%:*} MEASURE_CACHE=${mode#*:} MEASURE_LABEL="$label-${mode/:/-}" npx tsx scripts/measure/feed-images.ts \
      || { kill $server; wait $server || true; exit 1; }
  done
  kill $server 2>/dev/null || true
  wait $server || true
}

mkdir -p tmp
[ -n "${MEASURE_SKIP_AFTER:-}" ] || measure "после"
for variant in ${MEASURE_VARIANTS:-}; do
  patch -p1 < "${variant#*=}"
  measure "${variant%%=*}"
  patch -R -p1 < "${variant#*=}"
done
if [ -n "${MEASURE_BEFORE_PATCH:-}" ]; then
  patch -R -p1 < "$MEASURE_BEFORE_PATCH"
  measure "до"
  patch -p1 < "$MEASURE_BEFORE_PATCH"
fi
