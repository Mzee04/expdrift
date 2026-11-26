#!/usr/bin/env bash
# Runs ExpDrift against the live self-hosted Flagsmith seeded by up.sh. Prints no secrets.
set -uo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=selfhosted/.state/selfhosted.env
[ -f "$ENV_FILE" ] || { echo "Run npm run selfhosted:up first"; exit 2; }
[ -f dist/cli.js ] || npm run build >/dev/null
echo "== Live experiments read from self-hosted Flagsmith (GET only) =="
node dist/cli.js snapshot --env-file "$ENV_FILE" --output selfhosted/.state/live-snapshot.json
node -e 'const s=require("./selfhosted/.state/live-snapshot.json");for(const e of s.experiments)console.log(`- ${e.name}: flag ${e.flag.name}, variations ${e.flag.variations.map(v=>v.key).join(",")}, metric events ${e.metrics.map(m=>m.event).join(",")}, status ${e.status}`)'
echo
echo "== Bad PR (examples/demo-pr/bad) =="
node dist/cli.js check --env-file "$ENV_FILE" --base-dir examples/demo-shop --head-dir examples/demo-pr/bad
bad=$?
echo "exit code: $bad"
echo
echo "== Good PR (examples/demo-pr/good) =="
node dist/cli.js check --env-file "$ENV_FILE" --base-dir examples/demo-shop --head-dir examples/demo-pr/good
good=$?
echo "exit code: $good"
if [ "$bad" = 1 ] && [ "$good" = 0 ]; then echo "SELF-HOSTED E2E: PASS"; exit 0; else echo "SELF-HOSTED E2E: FAIL"; exit 1; fi
