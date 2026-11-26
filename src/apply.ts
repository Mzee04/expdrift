import { code } from "./rules/util.ts";
import { FixBranchConflictError, type GitHubApi } from "./github.ts";
import { esc } from "./report/markdown.ts";
import { applySuggestions } from "./report/suggestions.ts";
import type { Report } from "./types.ts";

export const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

export interface ApplyArgs {
  api: GitHubApi;
  prNumber: number;
  commenter: string;
  repoFullName: string;
  /** Runs the check for exactly these commits. Only called after the permission and fork checks pass. */
  analyze: (baseSha: string, headSha: string) => Promise<Report>;
}

export type ApplyResult =
  | { status: "refused"; reason: string }
  | { status: "nothing"; reason: string }
  | { status: "aborted"; reason: string }
  | { status: "opened"; number: number; url: string; applied: number; reused: boolean; skipped: string[] };

/**
 * Handles `/expdrift apply`, in this order:
 * 1. the commenter's real permission (GitHub API, not author_association) and 2. fork status,
 *    BEFORE any PR contents are read or Flagsmith is queried;
 * 3. the check runs for the PR's current head SHA, and the fix is built from files at that SHA;
 * 4. right before the branch is created the PR head is re-read, and the job aborts if it moved;
 * 5. a NEW branch and a SEPARATE PR targeting the PR's head branch (an existing ExpDrift fix
 *    branch/PR for the same head is reused, but never force-pushed over anyone's commits);
 * 6. after the branch is written and before the PR is opened, the head is re-read once more.
 * It never pushes to the PR branch or touches Flagsmith. Only "certain" suggestions that are not
 * manual-only are applied, and nothing is applied when the check is incomplete or unavailable.
 */
export async function applyFixes({ api, prNumber, commenter, repoFullName, analyze }: ApplyArgs): Promise<ApplyResult> {
  const permission = await api.getPermission(commenter);
  if (!WRITE_PERMISSIONS.has(permission)) {
    return { status: "refused", reason: `${code(commenter)} has ${code(permission)} permission. ${code("/expdrift apply")} needs write, maintain or admin.` };
  }
  const pr = await api.getPull(prNumber);
  if (!pr.head.repo || pr.head.repo.full_name !== repoFullName) {
    return { status: "refused", reason: "This PR comes from a fork, so ExpDrift cannot open a fix PR against it. Commit the suggestions by hand." };
  }
  const headSha = pr.head.sha;
  const report = await analyze(pr.base.sha, headSha);
  if (report.status === "incomplete" || report.status === "unavailable" || report.incompleteReasons.length || report.limitReached) {
    return {
      status: "refused",
      reason: `The check is ${report.status === "unavailable" ? "unavailable" : "incomplete"}${report.incompleteReasons.length ? ` (${report.incompleteReasons.map(esc).join(" ")})` : ""}, so ExpDrift will not apply fixes built on partial data. Fix the cause and reply ${code("/expdrift apply")} again.`,
    };
  }
  const fixable = report.findings.filter((f) => f.suggestion);
  const certain = fixable.filter((f) => f.confidence !== "likely" && !f.suggestion!.manual);
  if (!certain.length) {
    const likely = fixable.length - certain.length;
    return { status: "nothing", reason: likely ? `The ${likely} suggested ${likely === 1 ? "fix is" : "fixes are"} only likely matches, which ExpDrift never applies automatically. Review the suggestions by hand.` : "No findings have an automatic fix." };
  }
  const files = new Map<string, string>();
  for (const f of certain) {
    const path = f.suggestion!.file;
    if (files.has(path)) continue;
    const text = await api.getFile(path, headSha);
    if (text !== null) files.set(path, text);
  }
  // Only certain, automatic suggestions reach the patch; the rest are listed as not applied.
  const res = applySuggestions(files, certain);
  const manualSkips = fixable.filter((f) => !certain.includes(f)).map((f) => `${code(`${f.suggestion!.file}:${f.suggestion!.line}`)}: ${esc(`${f.rule} is a likely match or a manual-only suggestion, so it is never applied automatically. Review it and edit by hand.`)}`);
  const skipped = [...manualSkips, ...res.skipped.map((s) => `${code(`${s.file}:${s.line}`)}: ${esc(s.detail)}`)];
  if (!res.applied.length) return { status: "nothing", reason: `No fix could be applied. ${skipped.join(" ")}` };

  const now = await api.getPull(prNumber);
  if (now.head.sha !== headSha) {
    return { status: "aborted", reason: `The PR head moved from ${code(headSha.slice(0, 7))} to ${code(now.head.sha.slice(0, 7))} while ExpDrift was checking it, so no fix PR was opened. Reply ${code("/expdrift apply")} again to check the new head.` };
  }
  const changed = new Map([...res.files].filter(([p]) => res.applied.some((s) => s.file === p)));
  const newBranch = `expdrift/fix-pr-${pr.number}-${headSha.slice(0, 7)}`;
  let moved: string | null = null;
  let opened;
  try {
    opened = await api.createFixPullRequest({
      beforeOpen: async () => {
        const again = await api.getPull(prNumber);
        if (again.head.sha !== headSha) {
          moved = again.head.sha;
          throw new HeadMovedError();
        }
      },
      baseBranch: pr.head.ref,
      parentSha: headSha,
      newBranch,
      files: changed,
      message: `fix: restore Flagsmith experiment names and identity (ExpDrift, PR #${pr.number})`,
      title: `ExpDrift fixes for #${pr.number}`,
      body: [
        `Opened by ExpDrift after ${code(commenter)} (${permission}) replied ${code("/expdrift apply")} on #${pr.number}, checked at ${code(headSha.slice(0, 7))}.`,
        "",
        ...res.applied.map((s) => `- ${code(`${s.file}:${s.line}`)}: ${code(s.original.trim())} → ${code(s.replacement.trim())}`),
        ...(skipped.length ? ["", "Not applied:", ...skipped.map((s) => `- ${s}`)] : []),
        "",
        "Review and merge this into the PR branch yourself. ExpDrift did not push to your branch and did not change Flagsmith.",
      ].join("\n"),
    });
  } catch (err) {
    if (err instanceof HeadMovedError && moved) {
      return { status: "aborted", reason: `The PR head moved from ${code(headSha.slice(0, 7))} to ${code(String(moved).slice(0, 7))} while ExpDrift was preparing the fix, so no fix PR was opened. The branch ${code(newBranch)} was written but has no PR; delete it if you don't need it. Reply ${code("/expdrift apply")} again to check the new head.` };
    }
    if (err instanceof FixBranchConflictError) return { status: "refused", reason: esc(err.message) };
    throw err;
  }
  return { status: "opened", number: opened.number, url: opened.url, applied: res.applied.length, reused: !!opened.reused, skipped };
}

class HeadMovedError extends Error {}
