#!/usr/bin/env bash
# Replays the expdrift-fix skill steps exactly as an agent would, logging each command and its output.
set -uo pipefail
cd /tmp/skilldemo/shop
export PATH=$HOME/.local/bin:$PATH
set -a; . /workspace/expdrift/selfhosted/.state/selfhosted.env; set +a
export FLAGSMITH_API_KEY_localhost_8000="$FLAGSMITH_API_KEY"; unset FLAGSMITH_API_KEY
export FLAGSMITH_ENVIRONMENT="$FLAGSMITH_ENVIRONMENT_KEY" FLAGSMITH_PROJECT="$FLAGSMITH_PROJECT_ID" FLAGSMITH_SDK_API_URL="$FLAGSMITH_API_URL"
unset FLAGSMITH_ENVIRONMENT_KEY FLAGSMITH_PROJECT_ID FLAGSMITH_SERVER_SIDE_KEY FLAGSMITH_ADMIN_PASSWORD FLAGSMITH_ADMIN_EMAIL
S=/workspace/expdrift/skills/expdrift-fix
step() { echo "\$ $1"; bash -c "$1" 2>&1; echo; }
export EXPDRIFT="node /workspace/expdrift/dist/cli.js" BASE=main S
step 'flagsmith --version'
step "flagsmith config --jq '{api: .apiUrl.value, env: .environment.value}'"
step 'git diff --name-only "$BASE"...HEAD | xargs -r grep -lE '"'"'trackEvent|track_event|getExperimentFlag|get_experiment_flag|useExperiment|trackExposureEvent|identify\('"'"' 2>/dev/null'
step 'mkdir -p .expdrift && $S/scripts/snapshot-from-cli.sh .expdrift/before.json'
step '$EXPDRIFT check --base "$BASE" --offline .expdrift/before.json --format brief'
step '$EXPDRIFT check --base "$BASE" --offline .expdrift/before.json --format markdown > .expdrift/pr-body.md
$EXPDRIFT fix --base "$BASE" --offline .expdrift/before.json'
echo "[agent asks: Apply these 2 fixes on a new branch expdrift/fix-feature/checkout-cleanup? Nothing is pushed and Flagsmith is not changed. (yes/no)]"
echo "[human: yes]"; echo
step 'git switch -c "expdrift/fix-$(git branch --show-current)"'
step '$EXPDRIFT fix --base "$BASE" --offline .expdrift/before.json --yes'
step 'git diff --stat && npm test --silent 2>&1 | tail -3'
step 'git commit -qam "fix: restore Flagsmith experiment event names and identity (ExpDrift)" && git log --oneline -1'
step "echo 'gh pr create --draft --base \"feature/checkout-cleanup\" --head \"expdrift/fix-feature/checkout-cleanup\" --title \"ExpDrift fixes\" --body-file .expdrift/pr-body.md'"
step '$S/scripts/verify.sh .expdrift/before.json "$BASE"'
