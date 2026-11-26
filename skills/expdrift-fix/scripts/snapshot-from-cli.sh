#!/usr/bin/env bash
# Builds an ExpDrift snapshot of the RUNNING experiments using only read calls of the Flagsmith CLI.
# Usage: snapshot-from-cli.sh <out.json>
# Needs: flagsmith (CLI v2), node. Env: FLAGSMITH_ENVIRONMENT (client-side env key), FLAGSMITH_PROJECT,
# and the Admin API key the CLI reads (FLAGSMITH_API_KEY, or FLAGSMITH_API_KEY_<host>_<port> when self-hosted).
# Prints one summary line. Never prints keys.
set -euo pipefail
out="${1:?usage: snapshot-from-cli.sh <out.json>}"
env="${FLAGSMITH_ENVIRONMENT:?set FLAGSMITH_ENVIRONMENT}"
proj="${FLAGSMITH_PROJECT:?set FLAGSMITH_PROJECT}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

flagsmith api "/api/v1/environments/$env/experiments/?status=running" \
  --jq '[.results[] | {id, name, status, flag: {id: .feature.id, name: .feature.name, controlValue: .feature.initial_value}, metricIds: [.metrics[].metric]}]' \
  > "$tmp/experiments.json"

node -e 'for (const e of require(process.argv[1])) console.log(e.flag.name + " " + e.metricIds.join(" "))' "$tmp/experiments.json" |
while read -r flag metrics; do
  flagsmith feature variant list "$flag" --project "$proj" --jq '[.[] | {id, key, value}]' > "$tmp/variants-$flag.json"
  for m in $metrics; do
    [ -f "$tmp/metric-$m.json" ] || flagsmith api "/api/v1/environments/$env/experiment-metrics/$m/" \
      --jq '{id, name, event: (.definition.event // null)}' > "$tmp/metric-$m.json"
  done
done

node -e '
const fs = require("fs"); const [dir, out] = process.argv.slice(1);
const exps = JSON.parse(fs.readFileSync(dir + "/experiments.json", "utf8"));
const read = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"));
const snapshot = { fetchedAt: new Date().toISOString(), source: "flagsmith-cli", warnings: [], experiments: exps.map((e) => ({
  id: e.id, name: e.name, status: e.status,
  flag: { ...e.flag, variations: read("variants-" + e.flag.name + ".json").map((v) => ({ id: v.id, key: v.key || null, value: v.value ?? null })) },
  metrics: e.metricIds.map((id) => { const m = read("metric-" + id + ".json"); return { id: m.id, name: m.name, event: m.event, definitionUnknown: !m.event }; }),
})) };
fs.writeFileSync(out, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`snapshot: ${snapshot.experiments.length} running | ` + snapshot.experiments.map((e) => `${e.flag.name}[${e.flag.variations.map((v) => v.key ?? "NO-KEY").join(",")}] events=${e.metrics.map((m) => m.event).join(",")}`).join(" ; "));
' "$tmp" "$out"
