# expdrift-fix skill: token count of the demo run

Run on 26 Nov 2026 against self-hosted Flagsmith v2.295 (docker compose, this repo's `selfhosted/`), Flagsmith CLI v2.0.0,
demo repo = `examples/demo-shop` with the `examples/demo-pr/bad` change on a feature branch.
Commands and outputs are in `skill-demo-run.txt`; the replay script is `skill-demo-replay.sh` (paths are for the build machine).

| What the agent reads | o200k_base tokens | cl100k_base tokens |
| --- | ---: | ---: |
| `SKILL.md` | 1,355 | 1,353 |
| Every command + output of the whole job (scope, CLI snapshot, detect, propose, approval, fix on branch, test, commit, draft PR command, CLI verify) | 873 | 877 |
| **Total** | **2,228** | **2,230** |

Counted with `tiktoken` (encodings `o200k_base` and `cl100k_base`). Agent reasoning tokens are not included, because they depend on the agent.
What keeps it small: `--jq` on every Flagsmith CLI call, ExpDrift `--format brief` (one line per finding), a one-line snapshot summary,
`git diff --stat`, `tail -3` on tests, and an early exit when the PR touches no experiment code.
