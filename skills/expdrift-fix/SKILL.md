---
name: expdrift-fix
description: Find and repair code changes that silently break running Flagsmith experiments (renamed conversion events, swapped user identifiers, wrong variation keys) on a branch or pull request. Reads live experiments with the Flagsmith CLI, runs ExpDrift, proposes the fix, stops for human approval, applies it on a new branch, drafts the PR and re-verifies through the CLI. Use when a PR touches trackEvent, getExperimentFlag, useExperiment or identify calls, or when an experiment's results look flat.
license: MIT
compatibility: Needs the Flagsmith CLI v2 (flagsmith), git, node 20+ and npx; gh is optional for the PR step. Works with Flagsmith Cloud and self-hosted Flagsmith.
metadata:
  author: Toyyib Olamilekan
  version: "0.1.0"
---

# Repair experiment drift in a PR

Whole job: scope → read live experiments (CLI) → detect → propose → **human approves** → fix on a branch → draft PR → verify (CLI). Keep every command's output small: use `--jq`, `--format brief` and `--stat`.

## Safety rules (always)

- Flagsmith is **read-only** in this skill. Never run `flagsmith feature update|create|delete`, `feature variant add|update|delete`, `flag update|enable|disable|delete`, `segment create|update|delete`, `environment ...create|update|delete`, or `flagsmith api` with `-X`, `-F`, `-f` or `--input`. Running experiments are locked anyway, and these are production changes.
- Never print or echo API keys, `.env` files or `flagsmith auth token`.
- No code change, commit, push or PR until the human says yes to the exact diff. Never push to the PR's own branch or to `main`.
- Config problems (ED008 variation without a key) are for a human in the Flagsmith dashboard. Report them; do not try to fix them.

## 0. Preflight (one line each)

```sh
flagsmith --version
flagsmith config --jq '{api: .apiUrl.value, env: .environment.value}'
EXPDRIFT="${EXPDRIFT:-npx expdrift}"   # or: node /path/to/expdrift/dist/cli.js
```

Needs `FLAGSMITH_ENVIRONMENT` (client-side env key), `FLAGSMITH_PROJECT`, and the Admin API key in `FLAGSMITH_API_KEY`. Self-hosted: also `FLAGSMITH_API_URL`, and the key goes in `FLAGSMITH_API_KEY_<host>_<port>` (for `http://localhost:8000`: `FLAGSMITH_API_KEY_localhost_8000`). If anything is missing, ask the human to set it. Do not ask them to paste a key into chat.

## 1. Scope: stop early if the PR can't affect experiments

```sh
BASE=origin/main   # or the PR base branch
git diff --name-only "$BASE"...HEAD | xargs -r grep -lE 'trackEvent|track_event|getExperimentFlag|get_experiment_flag|useExperiment|trackExposureEvent|identify\(' 2>/dev/null
```

No files listed: say "no experiment code touched" and stop.

## 2. Read the live experiments with the CLI

```sh
mkdir -p .expdrift && scripts/snapshot-from-cli.sh .expdrift/before.json
```

Prints one line: running experiments, their variation keys and metric events. Only `flagsmith api` GETs and `flagsmith feature variant list` are used.

## 3. Detect

```sh
$EXPDRIFT check --base "$BASE" --offline .expdrift/before.json --format brief
```

One line per finding: `RULE E|W file:line | fix: <new line>` or `| manual: ...`. Exit 0 means clean: say so and stop. For a rule you need to explain: `$EXPDRIFT explain ED005`.

## 4. Propose, then STOP for approval

```sh
$EXPDRIFT check --base "$BASE" --offline .expdrift/before.json --format markdown > .expdrift/pr-body.md
$EXPDRIFT fix --base "$BASE" --offline .expdrift/before.json
```

The first line saves the full report as the future PR body (no output). The second is a dry run. Show the human the `would fix` lines and any `manual` items, then ask exactly:
"Apply these N fixes on a new branch `expdrift/fix-<current-branch>`? Nothing is pushed and Flagsmith is not changed. (yes/no)"
Wait. Anything other than a clear yes means stop.

## 5. Apply on a new branch

```sh
git switch -c "expdrift/fix-$(git branch --show-current)"
$EXPDRIFT fix --base "$BASE" --offline .expdrift/before.json --yes
git diff --stat && npm test --silent 2>&1 | tail -3
git commit -qam "fix: restore Flagsmith experiment event names and identity (ExpDrift)"
```

## 6. Draft the PR (local by default)

The body is in `.expdrift/pr-body.md` from step 4. Show the human this command; run it (and the push it needs) only if they say to:

```sh
echo 'gh pr create --draft --base "<original PR branch>" --head "<fix branch>" --title "ExpDrift fixes" --body-file .expdrift/pr-body.md'
```

The fix PR targets the original PR's branch, so its author reviews and merges it.

## 7. Verify through the CLI

```sh
scripts/verify.sh .expdrift/before.json "$BASE"
```

Expect: `flagsmith: unchanged`, the served variants (for example `control buy_now`) include every key the code compares against, and the ExpDrift summary `0E 0W`. Report these three lines to the human. A nonzero exit (Flagsmith changed, an evaluation failed, or a variant was never served) means stop and tell them.

## Report back (short)

Findings fixed (rule and file:line), manual items left for a human, the branch name, the draft PR command, and the three verify lines.
