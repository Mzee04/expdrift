#!/usr/bin/env bash
# Post-fix verification, read-only. Usage: verify.sh <before-snapshot.json> <base-ref>
# 1) re-reads Flagsmith through the CLI and proves flags/variations/metrics did not change,
# 2) evaluates the experiment flag for a few throwaway identities to confirm every variant key the
#    code compares against is really served. Flagsmith CLI v2 evaluates an identity transiently
#    unless --persist is passed (never pass it here). Checked on 26 Nov 2026: after these runs the
#    identity lists of Flagsmith Cloud (edge-identities) and self-hosted (identities) contained no
#    expdrift-verify-* identity. See docs/evidence/verify-identities.txt.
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
# Identities hash deterministically, so a few can all land in one arm: keep evaluating (up to 24)
# until control and every variation key has been served.
node -e 'for (const e of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).experiments) console.log(e.flag.name + " control " + e.flag.variations.map((v) => v.key).filter(Boolean).join(" "))' "$after" |
while read -r flag want; do
  seen=""
  for i in $(seq 1 24); do
    v="$(flagsmith evaluate "$flag" --identity "expdrift-verify-$i" --jq '.variant // "none"' 2>/dev/null || echo error)"   # transient: no --persist
    case " $seen " in *" $v "*) ;; *) seen="$seen $v" ;; esac
    missing=0; for k in $want; do case " $seen " in *" $k "*) ;; *) missing=1 ;; esac; done
    [ "$missing" = 0 ] && break
  done
  echo "served $flag:$seen ($i identities)"
done
${EXPDRIFT:-npx expdrift} check --base "$base" --offline "$after" --format brief
