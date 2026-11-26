# What was tested

Run on 26 Nov 2026 on Linux, Node 24.22.1.

| Command | Result |
| --- | --- |
| `npm run lint` (eslint + `tsc --noEmit`, strict) and `npm run typecheck` | pass, 0 problems |
| `npm test` (vitest, offline, no keys) | 7 files, 123 tests, all pass (after the review fixes; 61 before) |
| `.github/workflows/ci.yml` | runs the same lint, typecheck, test and build on every push and PR, then fails if `git diff --exit-code dist` shows `dist/` out of date |
| `npm run build` (esbuild) | `dist/index.js` (Action, `runs.using: node24`) and `dist/cli.js` |
| `npm run check:demo` (bad demo PR, recorded snapshot) | 3 findings (ED001, ED005, ED007), exit 1 |
| CLI on `examples/demo-pr/good` | no drift, exit 0 |
| `npm run selfhosted:up` from an empty Docker volume | official Flagsmith docker-compose (v2.295) up, demo experiment seeded and running |
| `npm run selfhosted:e2e` | live GET reads from self-hosted Flagsmith; bad PR exit 1 with the same 3 findings, good PR exit 0: [log](evidence/selfhosted-e2e.txt) |
| `selfhosted/traffic.sh` good then bad | Flagsmith stored 60 exposures + 20 `checkout_completed` (good), then the bad app sent `checkoutCompleted` keyed by email: [log](evidence/selfhosted-events.txt) |
| `npm run cloud:e2e` against Flagsmith Cloud (re-run after the review fixes: PASS) (project with the same demo experiment) | live GET reads from `api.flagsmith.com`; bad PR exit 1 with ED001, ED005, ED007, good PR exit 0: [log](evidence/cloud-e2e.txt) |
| `cloud/traffic.sh` good then bad against Cloud | Cloud's managed warehouse received 80 events (60 exposures, 10 `checkout_completed`, 10 `checkoutCompleted`), 3 unique names: [log](evidence/cloud-e2e.txt) |
| `skills/expdrift-fix` replayed end to end with Flagsmith CLI v2.0.0, on Cloud and on self-hosted | 3 findings → approval → 2 fixes on a new branch → commit → draft PR command → verify: Flagsmith unchanged, served `control buy_now`, `0E 0W`. About 2,220 tokens on each: [Cloud run](evidence/skill-demo-run-cloud.txt), [self-hosted run](evidence/skill-demo-run.txt), [count](evidence/skill-token-count.md) |
| `git grep -nE "ser\.[A-Za-z0-9]{10,}\|Api-Key [A-Za-z0-9.]{10,}" -- ':!dist'` | nothing found (the bundled TypeScript compiler in `dist/` matches the loose pattern on unrelated identifiers, so dist was also checked for the real sandbox key values: none) |

Test coverage by area:

- API client: responses recorded from Flagsmith Cloud (`test/fixtures/api/cloud/`) parse end to end; GET-only (a test fails if the client class gains any other method, or if `src/flagsmith` contains a non-GET request), `Api-Key` header, pagination, `status=running` filtering, zod parsing of responses recorded from self-hosted Flagsmith, unknown metric definitions, 401, 429 with `Retry-After`, request cap, outage (5xx, timeout, network) → pass with warning, 401/403/404 → misconfiguration failure, same-origin pagination only, 15 s timeout, request cap → incomplete, mv-options pagination, one request per shared metric.
- Scanner: Node, browser, React hook, Python (comments and strings masked); constants, `as const` maps, imported constants (named, `export { X as Y }`, `export default`, `module.exports`, `exports.k`); no symlinks followed out of the root; one `git cat-file --batch` per ref; identity aliases; unresolved identifiers; dynamic names → unverifiable; wrapper aliases from `.expdrift.yml`; switch cases; include/exclude and test-file skipping.
- Rules ED001 to ED009: positive and negative cases each, plus legacy findings present in base that must not be reported, and `.expdrift.yml` ignores.
- Report: escaping of PR and Flagsmith text (HTML, links, mentions, backticks, pipes), suppressed count, incomplete/unavailable states, sticky marker, merged suggestion for two rules on one line, footer, no `Api-Key` in output, brief format.
- Action (mocked Octokit): sticky comment updated not duplicated and only when the bot wrote it, posting errors fall back to the job summary, invalid `fail-on` fails, fork PRs report `skipped`, inline suggestions only on diff lines, outage passes unless `fail-on-api-error`, fork PRs exit cleanly, `/expdrift apply` refused for `read`, opens a separate branch + PR for `write` and never targets the PR branch for pushes, refuses before any read for `read`, aborts if the head moves, reuses the branch and PR, keeps file modes, other comments ignored.
- End to end: demo bad/good fixtures, git refs, `fix` dry run then `--yes` then clean re-check, config errors never echo a key.

Live runs: Flagsmith Cloud (`api.flagsmith.com`, organisation API key, Development environment) and self-hosted Flagsmith in Docker. ExpDrift ran unchanged on both. One fix came out of the Cloud run: `skills/expdrift-fix/scripts/verify.sh` evaluated 6 fixed identities, which all hash to the control arm on Cloud; it now evaluates up to 24 until control and every variation key are served.

## Review fixes (26 Nov 2026)

Every confirmed issue from the code reviews has a regression test in `test/review-fixes.test.ts` (engine, scanner, client, rules, report, action and apply) or `test/repo-setup.test.ts` (pinned example workflow, CI workflow, `verify.sh` never persisting identities). The reviewers' exploit probes were also re-run as a script against the reviewed commit `d6a577f` and against the fixed code: every exploit that worked before is blocked after.

`skills/expdrift-fix/scripts/verify.sh` does not create identities: Flagsmith CLI v2 evaluates transiently unless `--persist` is passed, and after the runs neither Flagsmith Cloud's edge identities nor self-hosted identities contained any `expdrift-verify-*` identity ([evidence](evidence/verify-identities.txt)).

