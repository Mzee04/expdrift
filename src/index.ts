import * as core from "@actions/core";
import * as github from "@actions/github";
import { fetchPrHeadWithGit, run } from "./action.ts";
import { octokitApi } from "./github.ts";

async function main(): Promise<void> {
  const token = core.getInput("github-token");
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;
  const apiKey = core.getInput("flagsmith-api-key");
  if (apiKey) core.setSecret(apiKey);
  const environmentKey = core.getInput("flagsmith-environment-key");
  if (environmentKey) core.setSecret(environmentKey);
  await run({
    core: {
      getInput: (n) => core.getInput(n),
      setOutput: (n, v) => core.setOutput(n, v),
      setFailed: (m) => core.setFailed(m),
      info: (m) => core.info(m),
      warning: (m) => core.warning(m),
      notice: (m) => core.notice(m),
      summary: async (md) => {
        await core.summary.addRaw(md).write();
      },
    },
    context: {
      eventName: github.context.eventName,
      repoFullName: `${owner}/${repo}`,
      payload: github.context.payload as never,
    },
    api: octokitApi(octokit, owner, repo),
    fetchPrHead: fetchPrHeadWithGit,
  });
}

main().catch((err) => core.setFailed(`ExpDrift crashed: ${(err as Error).message}`));
