# What was tested

Run on 26 Nov 2026 on Linux, Node 24.22.1.

| Command | Result |
| --- | --- |
| `npm run lint` (eslint + `tsc --noEmit`, strict) | pass, 0 problems |
| `npm test` (vitest, offline, no keys) | 5 files, 60 tests, all pass |
| `npm run build` (esbuild) | `dist/index.js` (Action, `runs.using: node24`) and `dist/cli.js` |
| `npm run check:demo` (bad demo PR, recorded snapshot) | 3 findings (ED001, ED005, ED007), exit 1 |
| CLI on `examples/demo-pr/good` | no drift, exit 0 |
| `npm run selfhosted:up` from an empty Docker volume | official Flagsmith docker-compose (v2.295) up, demo experiment seeded and running |
| `npm run selfhosted:e2e` | live GET reads from self-hosted Flagsmith; bad PR exit 1 with the same 3 findings, good PR exit 0: [log](evidence/selfhosted-e2e.txt) |
| `selfhosted/traffic.sh` good then bad | Flagsmith stored 60 exposures + 20 `checkout_completed` (good), then the bad app sent `checkoutCompleted` keyed by email: [log](evidence/selfhosted-events.txt) |
| `skills/expdrift-fix` replayed end to end against self-hosted Flagsmith with Flagsmith CLI v2.0.0 | 3 findings → approval → 2 fixes on a new branch → commit → draft PR command → verify: Flagsmith unchanged, served `control buy_now`, `0E 0W`. About 2,230 tokens: [run](evidence/skill-demo-run.txt), [count](evidence/skill-token-count.md) |
| `git grep -nE "ser\.[A-Za-z0-9]{10,}\|Api-Key [A-Za-z0-9.]{10,}" -- ':!dist'` | nothing found (the bundled TypeScript compiler in `dist/` matches the loose pattern on unrelated identifiers, so dist was also checked for the real sandbox key values: none) |

Test coverage by area:

- API client: GET-only (a test fails if the client class gains any other method, or if `src/flagsmith` contains a non-GET request), `Api-Key` header, pagination, `status=running` filtering, zod parsing of responses recorded from self-hosted Flagsmith, unknown metric definitions, 401, 429 with `Retry-After`, request cap, outage → pass with warning.
- Scanner: Node, browser, React hook, Python; constants, `as const` maps, imported constants; identity aliases; unresolved identifiers; dynamic names → unverifiable; wrapper aliases from `.expdrift.yml`; switch cases; include/exclude and test-file skipping.
- Rules ED001 to ED009: positive and negative cases each, plus legacy findings present in base that must not be reported, and `.expdrift.yml` ignores.
- Report: sticky marker, merged suggestion for two rules on one line, footer, no `Api-Key` in output, brief format.
- Action (mocked Octokit): sticky comment updated not duplicated, inline suggestions only on diff lines, outage passes unless `fail-on-api-error`, fork PRs exit cleanly, `/expdrift apply` refused for `read`, opens a separate branch + PR for `write` and never targets the PR branch for pushes, other comments ignored.
- End to end: demo bad/good fixtures, git refs, `fix` dry run then `--yes` then clean re-check, config errors never echo a key.

Live Flagsmith Cloud was not used (no Cloud key was available). All live runs were against self-hosted Flagsmith in Docker; Cloud uses the same Management API endpoints.
