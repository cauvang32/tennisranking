#!/usr/bin/env bash
# Wait for Redis to be ready via the configured port, then start PM2.
# Required when Redis runs inside Docker with a host port mapping
# (e.g. redis://127.0.0.1:6380) — Docker's port forwarding takes 10-30s.
#
# Usage: ./scripts/start-with-redis.sh [pm2 args...]
# Reads REDIS_PORT from .env (defaults to 6379).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"

# Read REDIS_PORT from .env (default 6379), parsing URLs safely even with credentials
REDIS_PORT="6379"
if [ -f "$ENV_FILE" ]; then
  PORT_LINE=$(grep -E '^REDIS_PORT=' "$ENV_FILE" 2>/dev/null | tail -1 || true)
  if [ -n "$PORT_LINE" ]; then
    REDIS_PORT=$(echo "$PORT_LINE" | cut -d'=' -f2 | tr -d '[:space:]')
  fi
  if [ "$REDIS_PORT" = "6379" ]; then
    URL_LINE=$(grep -E '^REDIS_URL=' "$ENV_FILE" 2>/dev/null | tail -1 || true)
    if [ -n "$URL_LINE" ]; then
      URL_VAL="${URL_LINE#REDIS_URL=}"
      EXTRACTED=$(REDIS_URL_TMP="$URL_VAL" node -e 'try { const u = new URL(process.env.REDIS_URL_TMP); console.log(u.port || "6379"); } catch { console.log("6379"); }' 2>/dev/null || echo "6379")
      if [ -n "$EXTRACTED" ] && [ "$EXTRACTED" != "6379" ]; then
        REDIS_PORT="$EXTRACTED"
      fi
    fi
  fi
fi

echo "⏳ Waiting for Redis on port ${REDIS_PORT}..."
MAX_WAIT=120  # seconds
ELAPSED=0

redis_ready() {
  if command -v docker >/dev/null 2>&1 && docker inspect -f '{{.State.Running}}' tennis-redis 2>/dev/null | grep -qx 'true'; then
    docker exec tennis-redis redis-cli ping 2>/dev/null | grep -qx 'PONG' && return 0
  fi
  nc -z -w1 127.0.0.1 "${REDIS_PORT}" >/dev/null 2>&1
}

while ! redis_ready; do
  if [ "$ELAPSED" -ge "$MAX_WAIT" ]; then
    echo "❌ Redis on port ${REDIS_PORT} did not become ready within ${MAX_WAIT}s"
    exit 1
  fi
  sleep 2
  ELAPSED=$((ELAPSED + 2))
done

echo "✅ Redis is ready on port ${REDIS_PORT} — starting PM2..."
exec pm2 startOrRestart ecosystem.config.cjs "$@"
