# What was tested

Run on 26 Nov 2026 on Linux, Node 24.22.1.

| Command | Result |
| --- | --- |
| `npm run lint` (eslint + `tsc --noEmit`, strict) and `npm run typecheck` | pass, 0 problems |
| `npm test` (vitest, offline, no keys) | 7 files, 181 tests, all pass (174 before the final review, 172 before the comment-link fix, 168 after the second review round, 123 after the first, 61 before it) |
| `.github/workflows/ci.yml` | runs the same lint, typecheck, test and build on every push and PR, then fails if `git diff --exit-code dist` shows `dist/` out of date |
| `npm run build` (esbuild) | `dist/index.js` (Action, `runs.using: node24`) and `dist/cli.js` |
| `npm run check:demo` (bad demo PR, recorded snapshot) | 3 findings (ED001, ED005, ED007), exit 1 |
| CLI on `examples/demo-pr/good` | no drift, exit 0, also exit 0 with `--fail-on-api-error` (no coverage gaps) |
| `npm run selfhosted:up` from an empty Docker volume | official Flagsmith docker-compose (v2.295) up, demo experiment seeded and running |
| `npm run selfhosted:e2e` | live GET reads from self-hosted Flagsmith; bad PR exit 1 with the same 3 findings, good PR exit 0: [log](evidence/selfhosted-e2e.txt) |
| `selfhosted/traffic.sh` good then bad | Flagsmith stored 60 exposures + 20 `checkout_completed` (good), then the bad app sent `checkoutCompleted` keyed by email: [log](evidence/selfhosted-events.txt) |
| `npm run cloud:e2e` against Flagsmith Cloud (re-run after the review fixes: PASS) (project with the same demo experiment) | live GET reads from `api.flagsmith.com`; bad PR exit 1 with ED001, ED005, ED007, good PR exit 0: [log](evidence/cloud-e2e.txt) |
| `cloud/traffic.sh` good then bad against Cloud | Cloud's managed warehouse received 80 events (60 exposures, 10 `checkout_completed`, 10 `checkoutCompleted`), 3 unique names: [log](evidence/cloud-e2e.txt) |
| `skills/expdrift-fix` replayed end to end with Flagsmith CLI v2.0.0, on Cloud and on self-hosted | 3 findings → approval → 2 fixes on a new branch → commit → draft PR command → verify: Flagsmith unchanged, served `control buy_now`, `0E 0W`. About 2,230 tokens on each: [Cloud run](evidence/skill-demo-run-cloud.txt), [self-hosted run](evidence/skill-demo-run.txt), [count](evidence/skill-token-count.md) |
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


## Second review round (26 Nov 2026)

A follow-up review of commit `2ea0ca8` (ChatGPT) and a DeepSeek review. Every issue was reproduced first: the new tests (section `R2-` in `test/review-fixes.test.ts`, 45 tests) were run against `2ea0ca8` and 39 failed there; the other 6 are guards that must pass before and after ([list](evidence/review2-prefix-failures.txt)). All pass now.

| Issue | Fix |
| --- | --- |
| `/expdrift apply` force-updated an existing fix branch | Commits carry an `ExpDrift-Fix: <branch>` trailer. An existing branch is only moved if its tip is ExpDrift's own commit on the same head, and then by a fast-forward (`force: false`), so a push in between is rejected by GitHub. Human commits: refuse and reply. |
| apply race after the branch is created (DeepSeek) | The head is re-read after the branch is written and before the PR is opened; if it moved, no PR is opened. |
| `mergeSuggestions` could fold a likely edit into a certain patch; apply passed likely findings on (DeepSeek) | Automatic and manual-only suggestions are merged separately; `applyFixes` passes only certain, automatic suggestions. |
| One dynamic call anywhere switched off coverage checks | Coverage is judged per running experiment; each gap is an incomplete reason, so strict mode fails. Unreadable source files and symlinks pointing outside the repo are reported too. |
| `verify.sh` exited 0 when a variant was never served or evaluation failed, and left its temp file | Exits 3 in both cases; `trap` removes the snapshot. |
| ED005 auto-fix across files or functions | Automatic only in the same function, or in two private helpers of one file only ever called from one scope with the same variable (the demo's shape). Otherwise no automatic fix. |
| ED007 always suggested the closest key | Case/separator-only differences: automatic. A unique typo within 2 edits: review-only (`suggestion.manual`, never applied). Anything else or a tie: no suggestion. |
| Fork PRs always passed | New `fork-pr-policy: fail` input (fail-closed, exit 3). README explains that a green step on a fork PR means "workflow succeeded", not "verified". |
| Redirects and plain http | `redirect: "manual"`; a 3xx is a misconfiguration. `http://` only for local and Docker hosts unless `allow-insecure-http`. |
| 401/403/404 on metric or variation reads became "incomplete" | They are misconfiguration and fail the check; outages there still make the result incomplete. |
| Request cap (DeepSeek) | Hitting it always fails the check (exit 3), even without strict mode. |
| CLI `snapshot`/`fix` ignored incomplete results | `snapshot` exits 3 on an outage or cap (2 on misconfiguration, 3 on incomplete with `--fail-on-api-error`); `fix --yes` refuses to write on an incomplete result; `/expdrift apply` refuses too. |
| Local fixes written without a last check | `writeFixSafely`: inside the root, not a symlink (`O_NOFOLLOW`), content unchanged since it was read. |
| Inline suggestions deduplicated against anyone's comment | Only ExpDrift's own review comments count. |
| Unsupported glob syntax silently matched literally (DeepSeek) | Documented; `[abc]`, extglobs, leading `!` and nested braces are listed as warnings in the report. Python scanner limits documented. |

Live runs after the fixes, with `dist/` rebuilt: self-hosted e2e PASS and Cloud e2e PASS (Development environment), same 3 findings on the bad PR and exit 0 on the good PR, also exit 0 on the good PR with `--fail-on-api-error` ([log](evidence/review2-e2e.txt)). `verify.sh` against live self-hosted Flagsmith with the real Flagsmith CLI: `flagsmith: unchanged`, `served checkout_button: control buy_now`, `0E 0W 1exp`, exit 0, no temp files left.

## Third pass (26 Nov 2026)

An independent re-review of `43b71a1`. The 4 new tests (section `R3` in `test/review-fixes.test.ts`) all failed on `43b71a1` and pass now. Lint, typecheck, build and the dist check, both demo PRs, self-hosted e2e and Cloud e2e (Development environment) were re-run green on the result ([log](evidence/review3-e2e.txt)).

| Issue | Severity | Fix |
| --- | --- | --- |
| Two different suggestions on one line (for example an ED001 fix and an ED005 review-only edit): GitHub got only the first inline, and the sticky comment dropped the second as "already posted" | medium | Posted suggestions are keyed by line and exact replacement; a second, different one stays in the comment as a diff. |
| CLI text output printed likely and review-only suggestions as `fix:` | low | Labelled "suggestion (review by hand, never auto-applied)". |
| An invalid `.expdrift.yml` on the base branch was reported as "Flagsmith unreachable" (exit 3) | low | Only Flagsmith API errors are "unreachable" (exit 3); other setup errors exit 2 with their own message. |
| `expdrift fix` printed lines without scrubbing the API key, and "Applied N fixes" counted fixes in files it refused to write | low | All `fix` output is scrubbed; only written files are listed as fixed and counted. |
| Docs: "incomplete" headline said only "Flagsmith data could not be read"; README said `snapshot` used the same exit codes as `check`, called ED001's typo match "one-edit" and ED004 always an error | low | Wording now matches the code (coverage gaps and unreadable files, snapshot's own codes, up to two edits, ED004 error/warning). |

## Final review (26 Nov 2026)

A last full pass over `d08a8a1`: fresh clone, `npm ci`, lint, typecheck, tests, build (rebuilt `dist/` was byte-identical to the committed one), action inputs against the code, a secret scan of the whole git history and working tree (no Flagsmith keys, tokens or passwords found), and the Agent Skill token count (SKILL.md recounted with tiktoken: 1,368 `o200k_base`, 1,365 `cl100k_base`, as documented). Probing real code patterns found three gaps, each fixed with tests that fail before the fix:

- ED001: renaming one `trackEvent` call while another call still sent the exact event was not reported, although conversions from that path were lost.
- ED006: removing `identifier` from a call on a shared client imported from a local module (no SDK import in that file) was not reported.
- ED007: comparisons on a destructured `const { variant } = ...getExperimentFlag(...)` or `useExperiment(...)` were not checked.

A shallow checkout (missing base/head commit) now fails with a `fetch-depth: 0` hint instead of a bare git error. The example workflow now pins `68c2988`, the reviewed code (it pinned `124a34c`, which predates the comment-link fix).
