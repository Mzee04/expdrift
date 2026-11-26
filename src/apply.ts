import type { GitHubApi } from "./github.ts";
import { applySuggestions } from "./report/suggestions.ts";
import type { Report } from "./types.ts";

export const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

export interface ApplyArgs {
  api: GitHubApi;
  prNumber: number;
  commenter: string;
  report: Report;
  repoFullName: string;
}

export type ApplyResult =
  | { status: "refused"; reason: string }
  | { status: "nothing"; reason: string }
  | { status: "opened"; number: number; url: string; applied: number };

/**
 * Handles `/expdrift apply`. Checks the commenter's real permission through the GitHub API
 * (not author_association), then opens a NEW branch and a SEPARATE PR that targets the PR's head
 * branch. It never pushes to the PR branch and never touches Flagsmith.
 */
export async function applyFixes({ api, prNumber, commenter, report, repoFullName }: ApplyArgs): Promise<ApplyResult> {
  const permission = await api.getPermission(commenter);
  if (!WRITE_PERMISSIONS.has(permission)) {
    return { status: "refused", reason: `@${commenter} has \`${permission}\` permission. \`/expdrift apply\` needs write, maintain or admin.` };
  }
  const pr = await api.getPull(prNumber);
  if (!pr.head.repo || pr.head.repo.full_name !== repoFullName) {
    return { status: "refused", reason: "This PR comes from a fork, so ExpDrift cannot open a fix PR against it. Commit the suggestions by hand." };
  }
  const fixable = report.findings.filter((f) => f.suggestion);
  if (!fixable.length) return { status: "nothing", reason: "No findings have an automatic fix." };
  const files = new Map<string, string>();
  for (const f of fixable) {
    const path = f.suggestion!.file;
    if (files.has(path)) continue;
    const text = await api.getFile(path, pr.head.sha);
    if (text !== null) files.set(path, text);
  }
  const res = applySuggestions(files, fixable);
  if (!res.applied.length) return { status: "nothing", reason: "The suggested lines changed since the check. Re-run ExpDrift." };
  const changed = new Map([...res.files].filter(([p]) => res.applied.some((s) => s.file === p)));
  const newBranch = `expdrift/fix-pr-${pr.number}-${pr.head.sha.slice(0, 7)}`;
  const opened = await api.createFixPullRequest({
    baseBranch: pr.head.ref,
    parentSha: pr.head.sha,
    newBranch,
    files: changed,
    message: `fix: restore Flagsmith experiment names and identity (ExpDrift, PR #${pr.number})`,
    title: `ExpDrift fixes for #${pr.number}`,
    body: [
      `Opened by ExpDrift after @${commenter} (${permission}) replied \`/expdrift apply\` on #${pr.number}.`,
      "",
      ...res.applied.map((s) => `- \`${s.file}:${s.line}\`: \`${s.original.trim()}\` → \`${s.replacement.trim()}\``),
      "",
      "Review and merge this into the PR branch yourself. ExpDrift did not push to your branch and did not change Flagsmith.",
    ].join("\n"),
  });
  return { status: "opened", number: opened.number, url: opened.url, applied: res.applied.length };
}
