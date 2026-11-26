#!/usr/bin/env bash
# Sends simulated visitors through the demo shop against Flagsmith Cloud (or any Flagsmith), using
# @flagsmith/nodejs with enableEvents. Usage: cloud/traffic.sh <env-file> [good|bad] [visitors]
# The env file needs FLAGSMITH_SERVER_SIDE_KEY. Keep it outside the repo. Prints no secrets.
set -euo pipefail
cd "$(dirname "$0")/.."
envfile="${1:?usage: cloud/traffic.sh <env-file> [good|bad] [visitors]}"; which="${2:-good}"; n="${3:-30}"
app=examples/demo-shop; [ "$which" = bad ] && app=examples/demo-pr/bad
[ -d examples/demo-shop/node_modules ] || (cd examples/demo-shop && npm install --no-audit --no-fund >/dev/null)
[ "$app" != examples/demo-shop ] && ln -sfn ../../demo-shop/node_modules "$app/node_modules"
set -a; . "$envfile"; set +a
unset FLAGSMITH_SDK_API_URL FLAGSMITH_EVENTS_API_URL   # SDK defaults = Flagsmith Cloud
PORT=3008 node "$app/server/index.js" >/dev/null 2>&1 & pid=$!
sleep 2
start=$RANDOM; exposures=0; conversions=0
for i in $(seq 1 "$n"); do
  v="$which-$start-$i"
  curl -s -b "visitor=$v" localhost:3008/api/button >/dev/null; exposures=$((exposures+1))
  [ $((i % 3)) = 0 ] && { curl -s -X POST -b "visitor=$v" localhost:3008/api/checkout >/dev/null; conversions=$((conversions+1)); }
done
kill -TERM $pid; wait $pid 2>/dev/null || true
[ "$app" != examples/demo-shop ] && rm -f "$app/node_modules"
echo "sent $exposures visitors ($which app), $conversions checkouts; prefix $which-$start"
