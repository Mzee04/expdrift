import { execFileSync } from "node:child_process";
import { applyFixes } from "./apply.ts";
import { analyze, exitCodeFor } from "./engine.ts";
import { scrub } from "./env.ts";
import { DEFAULT_API_URL, DEFAULT_DASHBOARD_URL, FlagsmithApiSource } from "./flagsmith/api.ts";
import type { ExperimentSource } from "./flagsmith/source.ts";
import { commentableLines, type GitHubApi } from "./github.ts";
import { renderJson } from "./report/json.ts";
import { inlineCommentBody, MARKER, renderMarkdown } from "./report/markdown.ts";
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
  const failOn = (core.getInput("fail-on") || "error") as "error" | "warning" | "never";
  return {
    apiKey: core.getInput("flagsmith-api-key"),
    environmentKey: core.getInput("flagsmith-environment-key"),
    projectId: core.getInput("flagsmith-project-id"),
    apiUrl: core.getInput("flagsmith-api-url") || DEFAULT_API_URL,
    dashboardUrl: core.getInput("flagsmith-dashboard-url") || DEFAULT_DASHBOARD_URL,
    failOn,
    failOnApiError: core.getInput("fail-on-api-error") === "true",
    source: core.getInput("source") || "api",
  };
}

async function upsertSticky(api: GitHubApi, pr: number, body: string): Promise<void> {
  const comments = await api.listIssueComments(pr);
  const mine = comments.find((c) => c.body?.includes(MARKER));
  if (mine) await api.updateIssueComment(mine.id, body);
  else await api.createIssueComment(pr, body);
}

async function postInlineSuggestions(api: GitHubApi, pr: number, headSha: string, report: Report): Promise<Set<string>> {
  const posted = new Set<string>();
  const files = await api.listPullFiles(pr);
  const lines = new Map(files.map((f) => [f.filename, commentableLines(f.patch)]));
  const existing = (await api.listReviewComments(pr)).map((c) => c.body ?? "");
  const done = new Set<string>();
  for (const f of report.findings) {
    const s = f.suggestion;
    if (!s || !lines.get(s.file)?.has(s.line)) continue;
    const where = `${s.file}:${s.line}`;
    posted.add(where);
    if (done.has(where)) continue;
    done.add(where);
    const marker = INLINE_MARKER(`${where}:${s.replacement}`);
    if (existing.some((b) => b.includes(marker))) continue;
    await api.createReviewComment(pr, { commit_id: headSha, path: s.file, line: s.line, body: `${marker}\n${inlineCommentBody(f)}` });
  }
  return posted;
}

function defaultTrees(baseSha: string, headSha: string) {
  return { base: new GitTree(baseSha), head: new GitTree(headSha) };
}

export async function run(deps: ActionDeps): Promise<number> {
  const { core, context, api } = deps;
  const inp = inputs(core);
  const isFork = (pr: NonNullable<ActionContext["payload"]["pull_request"]>) => !pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name;

  if (context.eventName === "pull_request" && context.payload.pull_request && isFork(context.payload.pull_request) && !inp.apiKey) {
    core.notice("ExpDrift: secrets are unavailable on fork PRs, so the check is skipped. A maintainer can run it from a branch in this repo.");
    return 0;
  }
  if (!inp.apiKey && !deps.source) {
    core.setFailed("ExpDrift: flagsmith-api-key is empty. Add it as a repository secret.");
    return 2;
  }
  if (inp.source === "mcp") core.warning("ExpDrift: source 'mcp' is not available in this version; using the Management API.");
  const source =
    deps.source ??
    new FlagsmithApiSource({ apiKey: inp.apiKey, environmentKey: inp.environmentKey, projectId: inp.projectId || null, apiUrl: inp.apiUrl, dashboardUrl: inp.dashboardUrl });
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
      core.setFailed(scrub(`ExpDrift: Flagsmith unreachable: ${(err as Error).message}`, [inp.apiKey]));
      return 3;
    }
    const inline = report.findings.length ? await postInlineSuggestions(api, pr.number, pr.head.sha, report) : new Set<string>();
    const body = scrub(renderMarkdown(report, { inlineSuggestions: inline }), [inp.apiKey]);
    await upsertSticky(api, pr.number, body);
    await core.summary(body);
    core.setOutput("findings-count", report.findings.length);
    core.setOutput("errors-count", report.findings.filter((f) => f.severity === "error").length);
    core.setOutput("report-json", scrub(renderJson(report), [inp.apiKey]));
    for (const w of report.warnings) core.warning(scrub(w, [inp.apiKey]));
    const code = exitCodeFor(report, inp.failOn);
    if (code) core.setFailed(`ExpDrift: ${report.findings.length} experiment drift findings. See the PR comment.`);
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
    const pr = await api.getPull(number);
    deps.fetchPrHead?.(number);
    const report = await check(pr.base.sha, pr.head.sha);
    const res = await applyFixes({ api, prNumber: number, commenter, report, repoFullName: context.repoFullName });
    const msg =
      res.status === "opened"
        ? `ExpDrift opened #${res.number} with ${res.applied} ${res.applied === 1 ? "fix" : "fixes"} targeting this PR's branch. Review and merge it yourself: ${res.url}`
        : `ExpDrift did not open a fix PR. ${res.reason}`;
    await api.createIssueComment(number, msg);
    core.info(msg);
    return 0;
  }

  core.info(`ExpDrift: event ${context.eventName} is not handled.`);
  return 0;
}

export function fetchPrHeadWithGit(pr: number): void {
  execFileSync("git", ["fetch", "--no-tags", "origin", `+refs/pull/${pr}/head:refs/remotes/expdrift/pr-${pr}`], { stdio: "inherit" });
}
