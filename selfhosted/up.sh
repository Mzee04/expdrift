#!/usr/bin/env bash
# One command: start self-hosted Flagsmith (official docker-compose) and seed the demo experiment.
set -euo pipefail
cd "$(dirname "$0")"
DOCKER="${DOCKER:-docker}"
$DOCKER compose -p expdrift-flagsmith -f docker-compose.yml up -d
echo "Waiting for Flagsmith on ${FLAGSMITH_API_URL:-http://localhost:8000} ..."
for _ in $(seq 1 90); do
  if curl -fsS "${FLAGSMITH_API_URL:-http://localhost:8000}/health" >/dev/null 2>&1; then break; fi
  sleep 2
done
node seed.ts
echo "Ready. Dashboard: ${FLAGSMITH_API_URL:-http://localhost:8000} (admin login is in selfhosted/.state/selfhosted.env)"
echo "Next: npm run selfhosted:e2e"
