import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { applyFixes } from "./apply.ts";
import { analyze, exitCodeFor, FlagsmithConfigError, parseFailOn, type FailOn } from "./engine.ts";
import { scrub } from "./env.ts";
import { DEFAULT_API_URL, DEFAULT_DASHBOARD_URL, FlagsmithApiSource } from "./flagsmith/api.ts";
import { FlagsmithApiError, type ExperimentSource } from "./flagsmith/source.ts";
import { commentableLines, isOwnComment, type GitHubApi } from "./github.ts";
import { renderJson } from "./report/json.ts";
import { inlineCommentBody, inlineKey, MARKER, prose, renderMarkdown, renderSkipped } from "./report/markdown.ts";
import { GitTree, type FileTree } from "./tree.ts";
import type { Report } from "./types.ts";

export interface ActionCore {
  getInput(name: string): string;
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  notice(message: string): void;
  summary(markdown: string): Promise<void>;
}

export interface ActionContext {
  eventName: string;
  repoFullName: string;
  payload: {
    pull_request?: { number: number; base: { sha: string; repo: { full_name: string } }; head: { sha: string; repo: { full_name: string } | null } };
    issue?: { number: number; pull_request?: unknown };
    comment?: { body?: string; user?: { login: string } };
  };
}

export interface ActionDeps {
  core: ActionCore;
  context: ActionContext;
  api: GitHubApi;
  source?: ExperimentSource;
  trees?: (baseSha: string, headSha: string) => { base: FileTree; head: FileTree };
  fetchPrHead?: (pr: number) => void;
}

const INLINE_MARKER = (key: string) => `<!-- expdrift-inline:${key} -->`;

function inputs(core: ActionCore) {
  return {
    apiKey: core.getInput("flagsmith-api-key"),
    environmentKey: core.getInput("flagsmith-environment-key"),
    projectId: core.getInput("flagsmith-project-id"),
    apiUrl: core.getInput("flagsmith-api-url") || DEFAULT_API_URL,
    dashboardUrl: core.getInput("flagsmith-dashboard-url") || DEFAULT_DASHBOARD_URL,
    failOnRaw: core.getInput("fail-on"),
    failOnApiError: core.getInput("fail-on-api-error") === "true",
    forkPolicyRaw: core.getInput("fork-pr-policy"),
    allowInsecureHttp: core.getInput("allow-insecure-http") === "true",
    source: core.getInput("source") || "api",
  };
}

async function upsertSticky(api: GitHubApi, pr: number, body: string): Promise<void> {
  const self = (await api.selfLogin?.()) ?? null;
  const comments = await api.listIssueComments(pr);
  // Only ExpDrift's own comment is updated: anyone can paste the marker into a comment.
  const mine = comments.find((c) => c.body?.includes(MARKER) && isOwnComment(c, self));
  if (mine) await api.updateIssueComment(mine.id, body);
  else await api.createIssueComment(pr, body);
}

async function postInlineSuggestions(api: GitHubApi, pr: number, headSha: string, report: Report, secrets: string[]): Promise<Set<string>> {
  const posted = new Set<string>();
  const files = await api.listPullFiles(pr);
  const lines = new Map(files.map((f) => [f.filename, commentableLines(f.patch)]));
  const self = (await api.selfLogin?.()) ?? null;
  // Only ExpDrift's own review comments count as "already posted": anyone can paste the marker.
  const existing = (await api.listReviewComments(pr)).filter((c) => isOwnComment(c, self)).map((c) => c.body ?? "");
  const done = new Map<string, string>();
  for (const f of report.findings) {
    const s = f.suggestion;
    if (!s || !lines.get(s.file)?.has(s.line)) continue;
    const where = `${s.file}:${s.line}`;
    // GitHub takes one suggestion per line. A second, different suggestion for the same line is not
    // marked as posted, so the sticky comment still shows it as a diff.
    if (done.has(where)) {
      if (done.get(where) === s.replacement) posted.add(inlineKey(s));
      continue;
    }
    done.set(where, s.replacement);
    const marker = INLINE_MARKER(`${where}:${createHash("sha256").update(s.replacement).digest("hex").slice(0, 16)}`);
    if (!existing.some((b) => b.includes(marker))) {
      await api.createReviewComment(pr, { commit_id: headSha, path: s.file, line: s.line, body: scrub(`${marker}\n${inlineCommentBody(f)}`, secrets) });
    }
    posted.add(inlineKey(s));
  }
  return posted;
}

function defaultTrees(baseSha: string, headSha: string) {
  return { base: new GitTree(baseSha), head: new GitTree(headSha) };
}

export async function run(deps: ActionDeps): Promise<number> {
  const { core, context, api } = deps;
  const inp = inputs(core);
  const secrets = [inp.apiKey];
  let failOn: FailOn;
  try {
    failOn = parseFailOn(inp.failOnRaw);
  } catch (err) {
    core.setFailed(`ExpDrift: ${(err as Error).message}`);
    return 2;
  }
  const forkPolicy = (inp.forkPolicyRaw || "skip").trim();
  if (forkPolicy !== "skip" && forkPolicy !== "fail") {
    core.setFailed(`ExpDrift: fork-pr-policy must be skip or fail (got "${forkPolicy}")`);
    return 2;
  }
  const isFork = (pr: NonNullable<ActionContext["payload"]["pull_request"]>) => !pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name;

  if (context.eventName === "pull_request" && context.payload.pull_request && isFork(context.payload.pull_request) && !inp.apiKey) {
    const reason = "Secrets are unavailable on fork PRs, so ExpDrift could not read the running experiments and did not check this PR. A maintainer can run it from a branch in this repo.";
    core.notice(`ExpDrift: skipped (unverified). ${reason}`);
    core.setOutput("status", "skipped");
    core.setOutput("findings-count", 0);
    core.setOutput("errors-count", 0);
    await core.summary(renderSkipped(reason));
    if (forkPolicy === "fail") {
      core.setFailed("ExpDrift: this fork PR was not verified and fork-pr-policy is fail. A maintainer can re-run the check from a branch in this repo.");
      return 3;
    }
    return 0;
  }
  if (!inp.apiKey && !deps.source) {
    core.setFailed("ExpDrift: flagsmith-api-key is empty. Add it as a repository secret.");
    return 2;
  }
  if (inp.source === "mcp") core.warning("ExpDrift: source 'mcp' is not available in this version; using the Management API.");
  const source =
    deps.source ??
    new FlagsmithApiSource({
      apiKey: inp.apiKey,
      environmentKey: inp.environmentKey,
      projectId: inp.projectId || null,
      apiUrl: inp.apiUrl,
      dashboardUrl: inp.dashboardUrl,
      allowInsecureHttp: inp.allowInsecureHttp,
    });
  const makeTrees = deps.trees ?? defaultTrees;

  const check = async (baseSha: string, headSha: string) => {
    const { base, head } = makeTrees(baseSha, headSha);
    return analyze({ source, base, head, failOnApiError: inp.failOnApiError });
  };

  if (context.eventName === "pull_request" && context.payload.pull_request) {
    const pr = context.payload.pull_request;
    let report: Report;
    try {
      report = await check(pr.base.sha, pr.head.sha);
    } catch (err) {
      if (err instanceof FlagsmithConfigError) {
        core.setFailed(scrub(`ExpDrift: ${err.message}`, secrets));
        return 2;
      }
      if (err instanceof FlagsmithApiError) {
        core.setFailed(scrub(`ExpDrift: Flagsmith unreachable: ${err.message}`, secrets));
        return 3;
      }
      // Anything else (an invalid .expdrift.yml in the base branch, a git error) is a setup problem.
      core.setFailed(scrub(`ExpDrift: ${(err as Error).message}`, secrets));
      return 2;
    }
    const problems: string[] = [];
    let inline = new Set<string>();
    if (report.findings.length) {
      try {
        inline = await postInlineSuggestions(api, pr.number, pr.head.sha, report, secrets);
      } catch (err) {
        problems.push(`Could not post inline suggestions (${(err as Error).message}); the fixes are in the comment instead.`);
      }
    }
    const body = scrub(renderMarkdown(report, { inlineSuggestions: inline }), secrets);
    try {
      await upsertSticky(api, pr.number, body);
    } catch (err) {
      problems.push(`Could not post the PR comment (${(err as Error).message}); the report is in this job summary.`);
    }
    for (const p of problems) core.warning(scrub(`ExpDrift: ${p}`, secrets));
    try {
      await core.summary(problems.length ? `${body}\n\n${problems.map((p) => `> **Note:** ${scrub(p, secrets)}`).join("\n")}` : body);
    } catch (err) {
      core.warning(`ExpDrift: could not write the job summary (${(err as Error).message}).`);
    }
    core.setOutput("status", report.status);
    core.setOutput("findings-count", report.findings.length);
    core.setOutput("errors-count", report.findings.filter((f) => f.severity === "error").length);
    core.setOutput("suppressed-count", report.suppressed.count);
    core.setOutput("report-json", scrub(renderJson(report), secrets));
    for (const w of [...report.warnings, ...report.incompleteReasons]) core.warning(scrub(w, secrets));
    const code = exitCodeFor(report, failOn, inp.failOnApiError);
    if (code === 1) core.setFailed(`ExpDrift: ${report.findings.length} experiment drift findings. See the PR comment.`);
    else if (code === 3) {
      core.setFailed(
        report.limitReached
          ? "ExpDrift: the Flagsmith request cap was hit, so the check is incomplete. This always fails; see the PR comment."
          : `ExpDrift: the check is ${report.status} and fail-on-api-error is true.`,
      );
    }
    return code;
  }

  if (context.eventName === "issue_comment" && context.payload.issue?.pull_request) {
    const body = (context.payload.comment?.body ?? "").trim();
    if (!/^\/expdrift\s+apply\b/.test(body)) {
      core.info("ExpDrift: comment is not `/expdrift apply`; nothing to do.");
      return 0;
    }
    const number = context.payload.issue.number;
    const commenter = context.payload.comment?.user?.login ?? "";
    let msg: string;
    let code = 0;
    try {
      const res = await applyFixes({
        api,
        prNumber: number,
        commenter,
        repoFullName: context.repoFullName,
        analyze: async (baseSha, headSha) => {
          deps.fetchPrHead?.(number);
          return check(baseSha, headSha);
        },
      });
      if (res.status === "opened") {
        msg = `ExpDrift ${res.reused ? "updated" : "opened"} #${res.number} with ${res.applied} ${res.applied === 1 ? "fix" : "fixes"} targeting this PR's branch. Review and merge it yourself: ${res.url}`;
        if (res.skipped.length) msg += `\n\nNot applied:\n${res.skipped.map((s) => `- ${s}`).join("\n")}`;
      } else msg = `ExpDrift did not open a fix PR. ${res.reason}`;
    } catch (err) {
      msg = `ExpDrift could not complete \`/expdrift apply\`: ${prose((err as Error).message)}. Nothing was pushed and Flagsmith was not changed.`;
      code = 1;
    }
    msg = scrub(msg, secrets);
    try {
      await api.createIssueComment(number, msg);
    } catch (err) {
      core.warning(scrub(`ExpDrift: could not reply on the PR (${(err as Error).message}).`, secrets));
    }
    core.info(msg);
    if (code) core.setFailed(msg);
    return code;
  }

  core.info(`ExpDrift: event ${context.eventName} is not handled.`);
  return 0;
}

export function fetchPrHeadWithGit(pr: number): void {
  execFileSync("git", ["fetch", "--no-tags", "origin", `+refs/pull/${pr}/head:refs/remotes/expdrift/pr-${pr}`], { stdio: "inherit" });
}
