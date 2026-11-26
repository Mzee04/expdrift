# ExpDrift

**A pull-request guard for running Flagsmith experiments.** ExpDrift reads your live experiments from Flagsmith and flags the PRs that would quietly break them: a renamed conversion event, a swapped user identifier, a variation key typo. It explains what broke, suggests the fix, and changes nothing until a human approves.

Author: Toyyib Olamilekan · License: MIT · Built for [Toggle Wars: The Flagsmith Experimentation Hackathon](https://www.wemakedevs.org/hackathons/flagsmith)

## The problem

Flagsmith Experimentation drops bad data without any error. From the [Flagsmith docs](https://docs.flagsmith.com/experimentation/run-an-experiment):

> "The event name is case-sensitive and must exactly match the metric's configured event name. Unmatched events are silently ignored."

> "Users must be identified. Exposures and conversion events are joined per identity, so use the same identifier for flags and events."

So a PR that renames `checkout_completed` to `checkoutCompleted`, or swaps `user.id` for `user.email` in one call, keeps every test green and breaks an experiment that is already collecting data. Nobody notices until the results page stays flat days later.

We reproduced exactly that on self-hosted Flagsmith ([evidence](docs/evidence/selfhosted-events.txt)) and on Flagsmith Cloud ([evidence](docs/evidence/cloud-e2e.txt)): after the "tidy-up" PR, conversions arrive as `checkoutCompleted` keyed by email, Flagsmith stores them without complaint, and the metric `checkout_completed` (keyed by user id) never counts them.

**Tested live on both Flagsmith Cloud (`api.flagsmith.com`) and self-hosted Flagsmith (official docker-compose v2.295).**

## What ExpDrift does

On every pull request it:

1. **Reads the live running experiments** for your Flagsmith environment through the Management API (GET only): each experiment's flag, its variations and keys, and each metric's event name.
2. **Scans the PR's base and head code** for the calls that feed those experiments: `getExperimentFlag`, `useExperiment`, `trackExposureEvent`, `trackEvent`, `identify` (Node, browser JS, React; Python best effort), including constants, `as const` maps, imported constants and your own wrapper functions.
3. **Reports only the drift this PR introduces** in one sticky PR comment: what broke, which running experiment it hurts, file and line, the Flagsmith rule it violates, and a fix.
4. **Changes nothing on its own.** Fixes are GitHub suggestion blocks a maintainer can commit, or a maintainer replies `/expdrift apply` and ExpDrift opens a *separate* fix PR. ExpDrift never writes to Flagsmith.

Example comment (from the demo PR):

```
## ExpDrift: 3 problems would break running experiments
### Experiment: Checkout button test
flag `checkout_button` · status running
| ED001 Conversion event removed or renamed (error) | server/index.js:27 | Event `checkout_completed` was renamed to `checkoutCompleted` ...
| ED005 Identity mismatch between exposure and conversion (error) | server/index.js:27 | ... sent with identity `user.email`, but exposures use `user.id` ...
| ED007 Unknown variation value (error) | server/index.js:22 | `variant === 'buynow'` matches no variation of `checkout_button` ...
ExpDrift changed nothing. Commit a suggestion yourself, or a maintainer can reply `/expdrift apply` to open a separate fix PR.
```

## Quickstart

### 1. Try it in 30 seconds (no keys)

```sh
npm install && npm run build
npm run check:demo
```

That runs ExpDrift on the bundled demo PR (`examples/demo-pr/bad` vs `examples/demo-shop`) with a recorded snapshot, prints three findings and exits 1. `examples/demo-pr/good` exits 0.

### 2. Self-hosted Flagsmith in one command (Track 3)

Needs Docker with Compose.

```sh
npm install && npm run build
npm run selfhosted:up      # official Flagsmith docker-compose + seeds a running experiment
npm run selfhosted:e2e     # ExpDrift reads the live experiment and checks the demo PRs
npm run selfhosted:traffic -- bad 30   # optional: send visitors through the drifting app and see what Flagsmith stored
npm run selfhosted:down -- -v          # stop and delete the sandbox
```

`selfhosted/up.sh` starts Flagsmith's own unmodified `docker-compose.yml` (API, task processor, Postgres, `EXPERIMENTATION_ENABLED=true`) on `http://localhost:8000`, then `selfhosted/seed.ts` creates an organisation, project, environment, the multivariate flag `checkout_button` (control `Checkout`, variation key `buy_now`), a Postgres event store, the metric `checkout_completed` and a running experiment. Credentials go to `selfhosted/.state/selfhosted.env` (git-ignored, never printed). If your Docker uses `sudo`, run `DOCKER="sudo docker" npm run selfhosted:up`.

The demo shop (`examples/demo-shop`) is a tiny Node server using `@flagsmith/nodejs` with `enableEvents: true`. Point it at any Flagsmith with `FLAGSMITH_SDK_API_URL` and `FLAGSMITH_EVENTS_API_URL`.

### 2b. Flagsmith Cloud

Tested live on Flagsmith Cloud too ([log](docs/evidence/cloud-e2e.txt)). Create the same demo experiment in a Cloud project (flag `checkout_button` with variation key `buy_now`, metric event `checkout_completed`, experiment started), put `FLAGSMITH_API_KEY`, `FLAGSMITH_ENVIRONMENT_KEY` and `FLAGSMITH_PROJECT_ID` (plus `FLAGSMITH_SERVER_SIDE_KEY` for traffic) in an env file **outside the repo**, then:

```sh
npm run cloud:e2e -- /path/to/cloud.env            # live GET reads, bad PR exit 1, good PR exit 0
npm run cloud:traffic -- /path/to/cloud.env bad 30  # optional: demo shop sends events to Cloud with enableEvents
```

No URL settings are needed for Cloud: ExpDrift, the Flagsmith CLI and `@flagsmith/nodejs` default to it.

### 3. The GitHub Action

```yaml
name: ExpDrift
on:
  pull_request:
  issue_comment:
    types: [created]
permissions:
  contents: read
  pull-requests: write
jobs:
  expdrift:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Mzee04/expdrift@<full 40-character commit SHA>   # pin a commit, not a tag or branch
        with:
          flagsmith-api-key: ${{ secrets.FLAGSMITH_API_KEY }}
          flagsmith-environment-key: ${{ vars.FLAGSMITH_ENVIRONMENT_KEY }}
          flagsmith-project-id: ${{ vars.FLAGSMITH_PROJECT_ID }}
```

The full example, including the `/expdrift apply` job, is in [`examples/workflows/expdrift.yml`](examples/workflows/expdrift.yml). `fetch-depth: 0` is required so ExpDrift can read the base commit.

| Input | Default | Notes |
| --- | --- | --- |
| `flagsmith-api-key` | (required) | Organisation API key, from a secret. Used for GET requests only. |
| `flagsmith-environment-key` | (required) | Environment whose running experiments are checked. |
| `flagsmith-project-id` | (required) | Used to read variations (`mv-options`) and build dashboard links. |
| `flagsmith-api-url` | `https://api.flagsmith.com` | Set this for self-hosted Flagsmith. |
| `flagsmith-dashboard-url` | `https://app.flagsmith.com` | For experiment links in the comment. |
| `github-token` | `${{ github.token }}` | To comment on the PR. |
| `fail-on` | `error` | `error`, `warning` or `never`. Any other value fails the step with a config error (exit 2) instead of silently using a default. |
| `fail-on-api-error` | `false` | Strict mode. By default a Flagsmith outage (5xx, timeout, network) passes with a warning and an incomplete result passes with its reasons listed, so neither blocks merges. Set `true` to fail on both. Misconfiguration (401, 403, 404) always fails. |
| `source` | `api` | `mcp` is reserved for a later version. |

Outputs: `findings-count`, `errors-count`, `report-json`, `status` (`clean`, `drift`, `incomplete`, `unavailable` or `skipped`) and `suppressed-count` (findings hidden by `ignore:` in the base branch's `.expdrift.yml`).

**Result states.** `clean`: no new drift. `drift`: new findings. `incomplete`: ExpDrift could not read everything it needed (a variation list failed, a metric failed or has an unknown definition, or the request cap was hit), so a clean result is not a guarantee; the reasons are listed in the comment. `unavailable`: Flagsmith could not be reached. `skipped`: a fork PR without secrets, nothing was verified.

**`/expdrift apply`** needs `contents: write`, so it lives in a separate job. In order, ExpDrift: checks the commenter's permission through `repos.getCollaboratorPermissionLevel` (admin, maintain or write; not `author_association`) before reading anything else; refuses fork PRs; re-runs the check bound to the PR's current head SHA; keeps only `certain` fixes ("likely" ones are never auto-applied); reads the files at that SHA; checks the head has not moved (if it has, it stops and asks for a new `/expdrift apply`); then creates the branch `expdrift/fix-pr-<n>-<sha>` and a separate PR that targets the PR's own branch, keeping each file's mode. Running it again for the same head reuses that branch and its open PR. Any error is posted back as a reply. It never pushes to the PR branch.

**Fork PRs:** `pull_request` runs from forks get a read-only token and no secrets, so ExpDrift does not check them: it exits 0 (neutral), sets `status=skipped` and writes a "skipped (unverified)" job summary. A passing ExpDrift step on a fork PR therefore means "not checked", not "clean"; review experiment code in fork PRs by hand or run `expdrift check` locally.

**Security.**
- Pin the action to a full commit SHA (`Mzee04/expdrift@<sha>`), not a tag or branch, so the code that receives your Flagsmith key cannot change under you.
- Never run `uses: ./` (the action code from the PR itself) in a workflow that has secrets, and don't switch to `pull_request_target` with a checkout of the PR's code: both run untrusted code with your secrets.
- `.expdrift.yml` is read from the PR's **base** branch, so a PR cannot silence ExpDrift by adding `ignore:` rules; a PR that changes the file gets a warning and its changes apply only after merge.
- The Flagsmith key is only sent to the configured API origin (pagination links to other hosts are refused), every request times out after 15 seconds, and text from the PR or from Flagsmith is escaped before it goes into a comment.

### 4. The CLI

```sh
npx expdrift check --base origin/main [--head HEAD] [--env-file .env] [--format text|brief|markdown|json] [--fail-on error|warning|never]
npx expdrift check --base-dir before/ --head-dir after/ --offline snapshot.json
npx expdrift snapshot --env-file .env --output snapshot.json   # record live experiments for offline runs
npx expdrift fix --base origin/main [--yes]                    # dry run; --yes writes the fixes to the working tree only
npx expdrift explain ED005
```

(Until ExpDrift is published to npm, use `node dist/cli.js` instead of `npx expdrift`.)

Environment: `FLAGSMITH_API_KEY`, `FLAGSMITH_ENVIRONMENT_KEY`, `FLAGSMITH_PROJECT_ID`, `FLAGSMITH_API_URL`, `FLAGSMITH_DASHBOARD_URL` (see [`.env.example`](.env.example)). Exit codes: 0 pass, 1 findings at or above `--fail-on`, 2 config error or Flagsmith misconfiguration (401, 403, 404, wrong environment), 3 with `--fail-on-api-error` only: Flagsmith unreachable or the result incomplete. With no `--head`, the working tree is checked, so uncommitted edits count.

### 5. Agent Skill: `expdrift-fix` (Track 4)

[`skills/expdrift-fix/SKILL.md`](skills/expdrift-fix/SKILL.md) takes a coding agent through the whole repair job with the **Flagsmith CLI**: scope the PR with `git diff | grep`, read the running experiments with `flagsmith api ... --jq` and `flagsmith feature variant list --jq`, run ExpDrift (`--format brief`), propose the diff, **stop for human approval**, apply it on a new branch, run tests, commit, draft the `gh pr create --draft` command, then verify with the CLI that Flagsmith is unchanged (`flagsmith evaluate` shows the served variants) and the re-check is clean. Flagsmith stays read-only throughout; the skill lists the CLI write commands it must never run.

Tested end to end against both Flagsmith Cloud and the self-hosted Flagsmith above: the whole job cost **about 2,220 tokens** on each (SKILL.md 1,355 + every command and output 865 on Cloud, 863 self-hosted, `o200k_base`). See [`docs/evidence/skill-token-count.md`](docs/evidence/skill-token-count.md), [`skill-demo-run-cloud.txt`](docs/evidence/skill-demo-run-cloud.txt) and [`skill-demo-run.txt`](docs/evidence/skill-demo-run.txt).

## Repo config: `.expdrift.yml` (optional)

```yaml
include: ["src/**", "server/**"]     # default: every file (**)
exclude: ["src/legacy/**"]           # node_modules, dist, build, vendor, coverage, venvs, minified files, fixtures and test files are always skipped
aliases:                              # your wrappers around the SDK
  trackEvent: ["analytics.track"]
  getExperimentFlag: ["flags.experiment"]
ignore:
  - rule: ED002
    file: "src/admin/**"
    reason: admin pages are excluded from the checkout experiment
```

ExpDrift reads this file from the PR's **base** branch, never from the PR head, so a PR can't ignore its own findings. The comment says how many findings were suppressed by `ignore:` rules. If a running experiment's flag or metric event appears in no scanned file (for example because `include` misses the folder), ExpDrift warns instead of reporting a silent pass.

Constants are resolved across files for `export const X = "..."`, `export const M = { k: "..." } as const`, `export { X as Y }`, `export default { k: "..." }`, `module.exports = { k: "..." }` and `exports.k = "..."`. Re-exports from another module (`export * from`, `export { X } from "./other"`) and values computed at runtime are not followed; calls using them are listed as unverifiable.

## Rules

| Rule | Severity | Catches | Example |
| --- | --- | --- | --- |
| ED001 | error | A running experiment's metric event is no longer sent (renamed or removed). Near matches are named: a case/separator difference gets a fix; a one-edit typo is "likely" with a suggestion that is never auto-applied; a version difference (`_v1` vs `_v2`) is a "likely" warning with no suggestion. | `trackEvent('checkout_completed')` → `trackEvent('checkoutCompleted')` |
| ED002 | warning | A metric event is sent nowhere and the PR touches tracking code (often a typo in a new call). | metric `signup_done`, code sends `signup_dne` |
| ED003 | error | A running experiment's flag lost every exposure call. `getIdentityFlags`/`getAllFlags` record nothing. | `getExperimentFlag(...)` replaced by `getIdentityFlags(...)` |
| ED004 | error | `getExperimentFlag` with a near-miss of a running flag name. | `'checkout-button'` vs `checkout_button` |
| ED005 | error / warning | Exposure and conversion use different identifiers (certain when both resolve, likely otherwise). A fix is offered only when the exposure's identifier is provably in scope at the conversion call. | `user.id` vs `user.email` |
| ED006 | error | A server conversion without `identifier`, or browser tracking before `identify()` in the same module. | `trackEvent('checkout_completed')` on the server |
| ED007 | error | Code compares `flag.variant` to something that is not `control` or a variation key, or `flag.value` to something that is not the control value or a variation value (type-aware: `=== 1` does not match `"1"`). | `flag.variant === 'buynow'` |
| ED008 | warning | Live config: a variation has no key, so it records no exposures. Human fix in the dashboard (variations are locked while running). | key = null |
| ED009 | error | Reserved event names starting with `$`. | `trackEvent('$purchase')` |

Only findings **new in head** are reported (a finding with the same rule, experiment and code identity in base is legacy and suppressed). ED008 and reserved metric names come from live config, so they always show. Names ExpDrift can't resolve statically (template strings, unknown variables) are listed under "Unverifiable call sites", never as errors.

## How it uses Flagsmith

All requests are `GET` with `Authorization: Api-Key <key>`:

- `GET /api/v1/environments/{env}/experiments/?status=running` (paginated)
- `GET /api/v1/environments/{env}/experiment-metrics/{id}/`: reads `definition.event` from `{"version": 1, "event": "..."}`; any other shape is reported as "unknown metric definition"
- `GET /api/v1/projects/{project}/features/{feature}/mv-options/` (paginated): variation keys and values

Each metric is read once even when several experiments share it, up to 6 requests run at a time, and exposure counts are not read (no rule uses them). The HTTP client class exposes only `get()`, and a test fails if it gains any other method or if Flagsmith code issues a non-GET request. It retries 429/5xx with backoff, honours `Retry-After`, times out each request after 15 seconds, only follows pagination links on the configured API origin, and caps a run at 500 requests (hitting the cap makes the result `incomplete`, never a silent pass). 401, 403, 404 and other 4xx answers mean misconfiguration and fail the check; only 5xx, timeouts and network errors count as an outage. Response shapes are parsed with `zod` and were checked against live Flagsmith Cloud and self-hosted Flagsmith v2.295 (recorded in `test/fixtures/api/cloud/` and `test/fixtures/api/`).

Use a dedicated Organisation API key. Flagsmith Organisation API keys are admin keys; key-level RBAC that limits a key to viewing needs a Scale-Up or Enterprise plan. ExpDrift's own code only reads either way.

## How it meets the judging criteria

**Track 2: AI Agents and Feature Flags**

| Judge point | Feature |
| --- | --- |
| Flagsmith CLI, API or MCP server | Management API reads of experiments, metrics, variations and exposures (Action and CLI); the Agent Skill uses the Flagsmith CLI. |
| Saves real time | Catches the break at review time, before merge, instead of days later on a flat results page and a re-run of the experiment. It reads the live config, so there is no tracking plan to maintain. |
| A human approves changes | Suggestion blocks a maintainer commits, `/expdrift apply` gated on write permission, `expdrift fix` is a dry run until `--yes`, and the skill stops for an explicit yes. ExpDrift never writes to Flagsmith. |
| Clear output | One sticky PR comment grouped by experiment with the quoted Flagsmith rule, inline suggestions, a job summary, JSON, and a one-line-per-finding `brief` format. |

**Track 3: Build on Open Source Flagsmith**

| Judge point | Feature |
| --- | --- |
| Self-hosted Flagsmith | Configurable API and dashboard URLs; tested end to end against Flagsmith's official docker-compose (v2.295) with Experimentation enabled ([log](docs/evidence/selfhosted-e2e.txt)); the same build also runs unchanged on Flagsmith Cloud ([log](docs/evidence/cloud-e2e.txt)). |
| Integrations and plugins | A GitHub Action, a CLI, and an Agent Skill. |
| Developer tools | Static analysis for TS/JS/React/Python call sites, wrapper aliases, base-vs-head diffing, suggested fixes. |
| Easy for others to reuse | `npm run selfhosted:up` gives anyone a running experiment in one command; the seed script and demo shop are reusable for any Flagsmith Experimentation tooling. |

**Track 4: Flagsmith Agent Skills**: see the skill section above (whole job, about 2,220 tokens on Cloud and self-hosted, CLI chained with git, grep, gh and `--jq`, read-only Flagsmith with an approval gate).

## Prior art and how ExpDrift differs

- **Flagsmith Code References** (`Flagsmith/ci` workflows) uploads file paths and line numbers of flag usages on pushes to main. It doesn't read experiments or metrics, compare event names, identity or variation keys, or comment on PRs.
- **[tripl check action](https://github.com/tripl-io/tripl-check-action)** checks tracking calls against a separately maintained tracking plan. ExpDrift needs no plan: its source of truth is the live running Flagsmith experiments, and it also checks the exposure-to-conversion identity join and variation keys.
- **[OpenFeature GitHub Action](https://github.com/open-feature/action)** compares flag manifests (state and defaults), not experiments, metrics or event names.
- **Feature-flag MCP agents** create and toggle flags from prompts. ExpDrift is a read-only reviewer for experiments already in flight.
- **Flagsmith's own "set up an experiment with a coding agent" prompt** sets up a new experiment. ExpDrift protects experiments that are already running from later code changes.

## Limitations

- Static analysis can't see names built only at runtime; those are listed as unverifiable.
- Identity resolution follows simple same-file aliases (`const id = user.id`). Values passed through function parameters are compared by name and reported as "likely".
- Python support is a best-effort scanner, not a parser: comments and string contents are masked before matching, so commented-out or quoted calls are ignored, but unusual syntax can still be missed.
- The directory scanner does not follow symlinked directories, or symlinked files that point outside the repo.
- Flagsmith Experimentation is in beta; its API shapes may change. ExpDrift parses defensively and warns instead of crashing.
- The `mcp` source is not implemented yet.
- Fork PRs are skipped (no secrets) and `/expdrift apply` refuses them; commit the suggestions by hand.
- Overlapping fixes from two rules on the same text are reported as a conflict with no suggestion.

## Honest timeline

The project started on 26 Nov 2026, inside the hacking window. Before that there were only the idea, research notes and a written build spec. All code, tests, fixtures and docs in this repo were written from 26 Nov 2026 onward (see the git history). Open-source libraries used: TypeScript (parser), zod, yaml, @actions/core, @actions/github, esbuild, vitest, eslint, typescript-eslint; the demo shop uses @flagsmith/nodejs; `selfhosted/docker-compose.yml` is Flagsmith's own file, unchanged.

## What was tested

See [`docs/TESTING.md`](docs/TESTING.md) for exact commands and results.

## Troubleshooting

- `migrate-db` exits with "Failed to connect to DB": your host firewall is dropping traffic between Docker containers on the compose network. Allow forwarding on Docker bridge interfaces, then `npm run selfhosted:up` again.
- The Flagsmith CLI says "OS keychain unavailable": set the key in `FLAGSMITH_API_KEY_<host>_<port>` (for example `FLAGSMITH_API_KEY_localhost_8000`) instead of logging in.
