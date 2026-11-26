#!/usr/bin/env bash
# Sends simulated visitors through the demo shop against self-hosted Flagsmith, then shows what
# Flagsmith stored. Usage: selfhosted/traffic.sh [good|bad] [visitors]
set -euo pipefail
cd "$(dirname "$0")/.."
which="${1:-good}"; n="${2:-30}"
app=examples/demo-shop; [ "$which" = bad ] && app=examples/demo-pr/bad
[ -d examples/demo-shop/node_modules ] || (cd examples/demo-shop && npm install --no-audit --no-fund >/dev/null)
[ "$app" != examples/demo-shop ] && ln -sfn ../../demo-shop/node_modules "$app/node_modules"
set -a; . selfhosted/.state/selfhosted.env; set +a
PORT=3007 node "$app/server/index.js" >/dev/null 2>&1 & pid=$!
sleep 2
start=$RANDOM
for i in $(seq 1 "$n"); do
  v="$which-$start-$i"
  curl -s -b "visitor=$v" localhost:3007/api/button >/dev/null
  [ $((i % 3)) = 0 ] && curl -s -X POST -b "visitor=$v" localhost:3007/api/checkout >/dev/null
done
kill -TERM $pid; wait $pid 2>/dev/null || true
[ "$app" != examples/demo-shop ] && rm -f "$app/node_modules"
${DOCKER:-docker} exec flagsmith_postgres psql -U postgres -d flagsmith -c \
  "select event, feature_name, count(*) as events, count(distinct identifier) as identities, min(identifier) as sample_identifier from experimentation_sdkexperimentationevent group by 1,2 order by 1;"
