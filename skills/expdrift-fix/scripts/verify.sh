#!/usr/bin/env bash
# Post-fix verification, read-only. Usage: verify.sh <before-snapshot.json> <base-ref>
# 1) re-reads Flagsmith through the CLI and proves flags/variations/metrics did not change,
# 2) evaluates the experiment flag for a few throwaway identities (transient, nothing persisted)
#    to confirm every variant key the code compares against is really served,
# 3) re-runs ExpDrift on the fixed tree.
set -euo pipefail
before="${1:?before snapshot}"; base="${2:?base ref}"
here="$(cd "$(dirname "$0")" && pwd)"
after="$(mktemp)"
"$here/snapshot-from-cli.sh" "$after" >/dev/null
strip='const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify(s.experiments))'
b="$(node -e "$strip" "$before")" || { echo "cannot read $before"; exit 2; }
a="$(node -e "$strip" "$after")" || { echo "cannot read fresh snapshot"; exit 2; }
if [ "$b" = "$a" ]; then echo "flagsmith: unchanged (experiments, variations, metrics identical before/after)"; else echo "flagsmith: CHANGED since the check - stop and tell the human"; exit 1; fi
for flag in $(node -e 'for (const e of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).experiments) console.log(e.flag.name)' "$after"); do
  seen=""
  for i in 1 2 3 4 5 6; do
    v="$(flagsmith evaluate "$flag" --identity "expdrift-verify-$i" --jq '.variant // "none"' 2>/dev/null || echo error)"
    case " $seen " in *" $v "*) ;; *) seen="$seen $v" ;; esac
  done
  echo "served $flag:$seen"
done
${EXPDRIFT:-npx expdrift} check --base "$base" --offline "$after" --format brief
