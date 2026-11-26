#!/usr/bin/env bash
# Runs ExpDrift against a live Flagsmith Cloud environment that has the demo experiment running
# (flag checkout_button with variation key buy_now, metric event checkout_completed).
# Usage: cloud/e2e.sh <env-file>   (FLAGSMITH_API_KEY, FLAGSMITH_ENVIRONMENT_KEY, FLAGSMITH_PROJECT_ID;
# keep the file outside the repo). GET requests only. Prints no secrets.
set -uo pipefail
cd "$(dirname "$0")/.."
ENV_FILE="${1:?usage: cloud/e2e.sh <env-file>}"
[ -f dist/cli.js ] || npm run build >/dev/null
snap="$(mktemp)"; trap 'rm -f "$snap"' EXIT
echo "== Live experiments read from Flagsmith Cloud (GET only) =="
node dist/cli.js snapshot --env-file "$ENV_FILE" --output "$snap" | sed "s#$snap#<tmp>/live-snapshot.json#"
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const e of s.experiments)console.log(`- ${e.name} (id ${e.id}): flag ${e.flag.name} (id ${e.flag.id}), variations ${e.flag.variations.map(v=>v.key).join(",")}, metric events ${e.metrics.map(m=>m.event).join(",")}, status ${e.status}`)' "$snap"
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
if [ "$bad" = 1 ] && [ "$good" = 0 ]; then echo "CLOUD E2E: PASS"; exit 0; else echo "CLOUD E2E: FAIL"; exit 1; fi
