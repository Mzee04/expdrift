# expdrift-fix skill: token count of the demo run

Run on 26 Nov 2026 with Flagsmith CLI v2.0.0, demo repo = `examples/demo-shop` with the `examples/demo-pr/bad` change on a feature branch,
against two live Flagsmith instances:

- **Flagsmith Cloud** (`api.flagsmith.com`): [`skill-demo-run-cloud.txt`](skill-demo-run-cloud.txt)
- **Self-hosted Flagsmith v2.295** (docker compose, this repo's `selfhosted/`): [`skill-demo-run.txt`](skill-demo-run.txt); replay script `skill-demo-replay.sh` (paths are for the build machine; the Cloud run used the same steps with the Cloud env file and no URL overrides)

| What the agent reads | Cloud o200k_base | Cloud cl100k_base | Self-hosted o200k_base | Self-hosted cl100k_base |
| --- | ---: | ---: | ---: | ---: |
| `SKILL.md` | 1,368 | 1,365 | 1,368 | 1,365 |
| Every command + output of the whole job (scope, CLI snapshot, detect, propose, approval, fix on branch, test, commit, draft PR command, CLI verify) | 865 | 868 | 863 | 867 |
| **Total** | **2,233** | **2,233** | **2,231** | **2,232** |

SKILL.md was recounted after the second review round added one sentence to step 7 (verify.sh now exits nonzero when a variant is never served or an evaluation fails): it was 1,355 / 1,353 before. The command outputs of a successful run are unchanged. Counted with `tiktoken` (encodings `o200k_base` and `cl100k_base`). Agent reasoning tokens are not included, because they depend on the agent.
What keeps it small: `--jq` on every Flagsmith CLI call, ExpDrift `--format brief` (one line per finding), a one-line snapshot summary,
`git diff --stat`, `tail -3` on tests, and an early exit when the PR touches no experiment code.
