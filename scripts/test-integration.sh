#!/usr/bin/env bash
# Pruebas de integración contra un Postgres REAL y desechable (contenedor temporal en el
# puerto 55432): aplica la migración, corre las pruebas *.integration.test.ts y lo destruye.
# Uso: npm run test:integration [archivos]. Con TEST_PG_NAME y TEST_PG_PORT distintos se pueden correr varias a la vez.
set -euo pipefail
NAME=${TEST_PG_NAME:-reminder-test-pg}
PORT=${TEST_PG_PORT:-55432}
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

docker run -d --name "$NAME" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=test -p "127.0.0.1:$PORT:5432" postgres:16-alpine >/dev/null
for _ in $(seq 1 40); do
  docker exec "$NAME" pg_isready -U postgres -d test >/dev/null 2>&1 && break
  sleep 1
done
sleep 1

export TEST_DATABASE_URL="postgresql://postgres:test@127.0.0.1:$PORT/test"
DATABASE_URL="$TEST_DATABASE_URL" npx tsx src/db/migrate.ts >/dev/null
npx vitest run --config vitest.integration.config.ts "$@"
